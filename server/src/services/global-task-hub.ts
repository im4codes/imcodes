import { WebSocket } from 'ws';
import { createHash, randomUUID } from 'node:crypto';
import {
  GLOBAL_TASK_BRAIN_TEXT_MAX_CHARS,
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_NOTIFY_CHANNEL,
  GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
  isGlobalTaskGroupMetadataEqual,
  pickGlobalTaskGroupMetadata,
  serializeBoundedPgNotifyPayload,
  truncateGlobalBrainText,
  type CloudDocUpdatedEvent,
  type GlobalTaskAccessScope,
  type GlobalTaskBrainStateEvent,
  type GlobalTaskBrainTextEvent,
  type GlobalTaskGroupMetadata,
  type GlobalTaskNotificationEvent,
  type GlobalTaskServerFrame,
  type GlobalTaskShareRole,
  type GlobalTaskSummaryRow,
  type ServerDocUpdatedEvent,
} from '../../../shared/global-task-mode.js';
import {
  ASK_QUESTION_PUSH_TOOL_USE_ID_MAX_CHARS,
  type PushNotificationType,
} from '../../../shared/push-notifications.js';
import { encodeAskQuestionEventIdFields } from '../util/ask-question-event-id.js';
import {
  ASK_ANSWER_RESOLVED_MSG,
  resolveAskQuestionKey,
  type AskAnswerResolvedItem,
} from '../../../shared/ask-answer.js';
import type {
  RecentTopicsUpdatedAction,
  RecentTopicsUpdatedWsMessage,
} from '../../../shared/recent-topics.js';
import type { Database } from '../db/client.js';
import { pushStreamHub, type PushStreamHub } from './push-stream-hub.js';
import { scheduleLiveActivityStateUpdate } from './live-activity-push.js';
import {
  emitGlobalTaskPgNotify,
  getGlobalTaskSummaryForServerTask,
  getServerMetaForGlobalTask,
  listGlobalTaskSnapshotWithAccessForUser,
  projectTasksSchedulingForAccess,
  resolveGlobalTaskAccessDetailsForUser,
  type ResolvedGlobalTaskServerAccess,
} from '../db/global-task-summaries.js';
import {
  claimCloudDocLiveOpDispatchCas,
  deleteCloudDocLiveSocket,
  deleteCloudDocLiveSocketsForConn,
  expirePendingCloudDocLiveOpCas,
  findCloudDocLiveOpByOpId,
  getCloudDocEditorSessionById,
  verifyAndActivateCloudDocEditorSession,
  listActiveCloudDocEditorSessions,
  lockCloudDocReadAclChainInTx,
  markDispatchedCloudDocLiveOpOutcomeUnknownCas,
  parseCloudDocVersion,
  rejectCloudDocLiveOpCas,
  resolveCloudDocAccess,
  upsertCloudDocLiveSocket,
} from '../db/cloud-docs.js';
import {
  CLOUD_DOC_LIVE_OP_ACK_TIMEOUT_MS,
  CLOUD_DOC_EDITOR_ACTIVE_TTL_MS,
  CLOUD_DOC_EDITOR_RECONNECT_GRACE_MS,
  CLOUD_DOC_LIVE_OP_SWEEP_INTERVAL_MS,
  CLOUD_SKILL_DOCS_WS,
  type CloudDocShareRole,
} from '../../../shared/cloud-docs.js';
import { WsBridge } from '../ws/bridge.js';
import {
  buildExpiredOpResultJson,
  buildRejectedOpResultJson,
  reconcileStaleCloudDocLiveOps,
  recordLiveClientAckAndMaybeFinalize,
  verifyCloudDocEditorSessionToken,
} from './cloud-doc-live-ops.js';
import { releaseCloudDocEditorSession } from './cloud-doc-editor-sessions.js';
import { triggerOnlyOfficeForcesave } from './onlyoffice-command.js';
import type { Env } from '../env.js';
import type { CloudDocStorage } from '../storage/cloud-doc-storage.js';
import { getDocumentShareById, resolveEffectiveDocumentAccess } from '../db/document-sharing.js';
import { evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import {
  COMPANION_REVOKED_WS_REASON,
  matchesCompanionFilter,
  parseCompanionTicketClaims,
  type CompanionCredentialRecord,
  type CompanionProvenance,
  type CompanionWsFilter,
  type LiveCompanionConnectionEntry,
} from '../security/companion-ws.js';
import type { CompanionAccountSource } from '../../../shared/multi-account.js';
import { ACCOUNT_WS_CLOSE_CODE } from '../../../shared/user-status.js';
import logger from '../util/logger.js';

interface CloudDocSubMeta {
  editorGeneration: number;
  editorSessionKey: string | null;
  editorSessionToken: string | null;
  editorRoomId: string | null;
  engine: string | null;
  mode: string | null;
  role: CloudDocShareRole | null;
}

interface ClientServerAccessEntry extends GlobalTaskGroupMetadata {
  scope: 'full' | 'sessions';
  accessScope: GlobalTaskAccessScope;
  shareRole: GlobalTaskShareRole;
  hasDirectShare?: boolean;
  hasDirectServerShare?: boolean;
  directSharedBrainSessions?: Set<string>;
  hasOversightFull?: boolean;
  oversightBrainSessions?: Set<string>;
  allowedBrainSessions?: Set<string>;
  sessionRoles?: Map<string, GlobalTaskShareRole>;
}

const MAX_EXPIRY_TIMER_DELAY_MS = 0x7fffffff;

interface ClientSubscription {
  ws: WebSocket;
  connId: string;
  userId: string;
  db: Database;
  sessionEpoch: number;
  companion?: CompanionProvenance;
  targetIssuedAt?: number;
  invalidationEpoch: number;
  effectiveAclGeneration: number;
  latestAclSeq: number;
  snapshotSeq: number;
  filterRevision: number;
  publishedFilterRevision: number;
  hasReceivedFilter: boolean;
  inFlightSnapshot: {
    invalidationEpoch: number;
    effectiveAclGeneration: number;
    filterRevision: number;
    aclSeq: number;
  } | null;
  initialSnapshotSent: boolean;
  accessByServer: Map<string, ClientServerAccessEntry>;
  publishedAccessByServer: Map<string, ClientServerAccessEntry>;
  mutedServerIds: Set<string>;
  mutedProjectKeys: Set<string>;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  docSubs: Map<string, CloudDocSubMeta>;
  lastDocHeartbeat?: number;
  docSubSeq: Map<string, number>;
  docSubMutations: Map<string, Promise<void>>;
}

interface VerifiedRecipientAccess {
  sub: ClientSubscription;
  entry: ClientServerAccessEntry;
  epochKey: string;
  invalidationEpoch: number;
  effectiveAclGeneration: number;
  earliestExpiresAt: number | null;
}

interface ResolvedLiveUserAcl {
  allowed: boolean;
  accessMap: Map<string, ClientServerAccessEntry>;
  earliestExpiresAt: number | null;
  epochKey: string;
  aclSeq: number;
  resolvedAt: number;
}

function toClientAccessMap(accesses: readonly ResolvedGlobalTaskServerAccess[]): Map<string, ClientServerAccessEntry> {
  const out = new Map<string, ClientServerAccessEntry>();
  for (const a of accesses) {
    out.set(a.server.id, {
      scope: a.scope,
      accessScope: a.accessScope,
      shareRole: a.shareRole,
      ...(a.hasDirectShare ? { hasDirectShare: true } : {}),
      ...(a.hasDirectServerShare ? { hasDirectServerShare: true } : {}),
      ...(a.directSharedBrainSessions ? { directSharedBrainSessions: new Set(a.directSharedBrainSessions) } : {}),
      ...(a.hasOversightFull ? { hasOversightFull: true } : {}),
      ...(a.oversightBrainSessions ? { oversightBrainSessions: new Set(a.oversightBrainSessions) } : {}),
      ...(a.allowedBrainSessions ? { allowedBrainSessions: new Set(a.allowedBrainSessions) } : {}),
      ...(a.sessionRoles ? { sessionRoles: new Map(a.sessionRoles) } : {}),
      ...pickGlobalTaskGroupMetadata(a),
    });
  }
  return out;
}

function cloneClientAccessMap(src: ReadonlyMap<string, ClientServerAccessEntry>): Map<string, ClientServerAccessEntry> {
  const out = new Map<string, ClientServerAccessEntry>();
  for (const [id, entry] of src) {
    out.set(id, {
      ...entry,
      ...(entry.groupAncestors ? { groupAncestors: entry.groupAncestors.map((a) => ({ ...a })) } : {}),
      ...(entry.directSharedBrainSessions ? { directSharedBrainSessions: new Set(entry.directSharedBrainSessions) } : {}),
      ...(entry.oversightBrainSessions ? { oversightBrainSessions: new Set(entry.oversightBrainSessions) } : {}),
      ...(entry.allowedBrainSessions ? { allowedBrainSessions: new Set(entry.allowedBrainSessions) } : {}),
      ...(entry.sessionRoles ? { sessionRoles: new Map(entry.sessionRoles) } : {}),
    });
  }
  return out;
}

function diffClientAccessMaps(
  prev: ReadonlyMap<string, ClientServerAccessEntry>,
  next: ReadonlyMap<string, ClientServerAccessEntry>,
): { lost: boolean; gained: boolean } {
  let lost = false;
  let gained = false;
  const roleRank: Record<GlobalTaskShareRole, number> = { owner: 3, participant: 2, viewer: 1 };

  for (const [serverId, prevEntry] of prev) {
    const nextEntry = next.get(serverId);
    if (!nextEntry) {
      lost = true;
      continue;
    }
    if (roleRank[nextEntry.shareRole] < roleRank[prevEntry.shareRole]) lost = true;
    else if (roleRank[nextEntry.shareRole] > roleRank[prevEntry.shareRole]) gained = true;

    if (prevEntry.hasDirectShare && !nextEntry.hasDirectShare) lost = true;
    else if (!prevEntry.hasDirectShare && nextEntry.hasDirectShare) gained = true;

    if (prevEntry.hasDirectServerShare && !nextEntry.hasDirectServerShare) lost = true;
    else if (!prevEntry.hasDirectServerShare && nextEntry.hasDirectServerShare) gained = true;

    if (prevEntry.hasOversightFull && !nextEntry.hasOversightFull) lost = true;
    else if (!prevEntry.hasOversightFull && nextEntry.hasOversightFull) gained = true;

    const prevDirect = prevEntry.directSharedBrainSessions ?? new Set<string>();
    const nextDirect = nextEntry.directSharedBrainSessions ?? new Set<string>();
    for (const s of prevDirect) {
      if (!nextDirect.has(s)) lost = true;
    }
    for (const s of nextDirect) {
      if (!prevDirect.has(s)) gained = true;
    }

    const prevOversight = prevEntry.oversightBrainSessions ?? new Set<string>();
    const nextOversight = nextEntry.oversightBrainSessions ?? new Set<string>();
    for (const s of prevOversight) {
      if (!nextOversight.has(s)) lost = true;
    }
    for (const s of nextOversight) {
      if (!prevOversight.has(s)) gained = true;
    }

    if (prevEntry.accessScope !== nextEntry.accessScope
      || !isGlobalTaskGroupMetadataEqual(prevEntry, nextEntry)) {
      gained = true;
    }

    if (prevEntry.scope === 'full' && nextEntry.scope === 'sessions') {
      lost = true;
    } else if (prevEntry.scope === 'sessions' && nextEntry.scope === 'full') {
      gained = true;
    } else if (prevEntry.scope === 'sessions' && nextEntry.scope === 'sessions') {
      const prevSessions = prevEntry.allowedBrainSessions ?? new Set<string>();
      const nextSessions = nextEntry.allowedBrainSessions ?? new Set<string>();
      for (const s of prevSessions) {
        if (!nextSessions.has(s)) lost = true;
        else {
          const pRole = prevEntry.sessionRoles?.get(s) ?? prevEntry.shareRole;
          const nRole = nextEntry.sessionRoles?.get(s) ?? nextEntry.shareRole;
          if (roleRank[nRole] < roleRank[pRole]) lost = true;
          else if (roleRank[nRole] > roleRank[pRole]) gained = true;
        }
      }
      for (const s of nextSessions) {
        if (!prevSessions.has(s)) gained = true;
      }
    } else if (prevEntry.scope === 'full' && nextEntry.scope === 'full') {
      const allOverrideSessions = new Set<string>([
        ...(prevEntry.sessionRoles?.keys() ?? []),
        ...(nextEntry.sessionRoles?.keys() ?? []),
      ]);
      for (const s of allOverrideSessions) {
        const pRole = prevEntry.sessionRoles?.get(s) ?? prevEntry.shareRole;
        const nRole = nextEntry.sessionRoles?.get(s) ?? nextEntry.shareRole;
        if (roleRank[nRole] < roleRank[pRole]) lost = true;
        else if (roleRank[nRole] > roleRank[pRole]) gained = true;
      }
    }
  }
  for (const serverId of next.keys()) {
    if (!prev.has(serverId)) gained = true;
  }
  return { lost, gained };
}

function isBrainSessionAllowed(entry: ClientServerAccessEntry | undefined, brainSession?: string): boolean {
  if (!entry) return false;
  if (entry.scope === 'full') return true;
  const trimmed = typeof brainSession === 'string' ? brainSession.trim() : '';
  return Boolean(trimmed && entry.allowedBrainSessions?.has(trimmed));
}

function hasDirectSessionAccessForEntry(entry: ClientServerAccessEntry, sessionName: string): boolean {
  if (entry.accessScope === 'owner' || entry.hasDirectServerShare) return true;
  const trimmed = typeof sessionName === 'string' ? sessionName.trim() : '';
  return Boolean(trimmed && entry.directSharedBrainSessions?.has(trimmed));
}

function isClientAccessEntryEqual(a: ClientServerAccessEntry, b: ClientServerAccessEntry): boolean {
  const d = diffClientAccessMaps(new Map([['_', a]]), new Map([['_', b]]));
  return !d.lost && !d.gained;
}

function decorateTaskForClientAccess(task: GlobalTaskSummaryRow, entry: ClientServerAccessEntry): GlobalTaskSummaryRow {
  const effectiveRole = (task.brainSession ? entry.sessionRoles?.get(task.brainSession) : undefined) ?? entry.shareRole;
  const needsMeta = entry.accessScope !== 'owner' || effectiveRole !== 'owner'
    || Boolean(
      entry.groupId
      || entry.groupName
      || entry.parentGroupId
      || entry.parentGroupName
      || entry.groupAncestors?.length
      || entry.ownerLabel,
    );
  if (!needsMeta) return task;
  return {
    ...task,
    accessScope: entry.accessScope,
    shareRole: effectiveRole,
    ...pickGlobalTaskGroupMetadata(entry),
  };
}

export interface DocWsSocketClaims {
  serverId: string;
  path: string;
  userId?: string | null;
  userScope?: string | null;
  shareId?: string | null;
  externalShareToken?: string | null;
  deviceToken?: string | null;
  deviceTokenHash?: string | null;
  sessionName?: string | null;
  sva?: number | null;
  iat?: number | null;
  companionParentUserId?: string;
  source?: CompanionAccountSource;
  slotFamilyHash?: string;
  parentIat?: number;
}

interface DocWsSubscription {
  ws: WebSocket;
  db: Database;
  claims: DocWsSocketClaims;
}

export type ServerDocAccessVerifier = (
  db: Database,
  claims: DocWsSocketClaims,
) => Promise<{ allowed: boolean }>;

type GlobalTaskNotifyEnvelope =
  | { kind: 'task'; serverId: string; taskId: string; ts: number }
  | {
    kind: 'brain_text';
    serverId: string;
    serverName: string;
    sessionName: string;
    projectName?: string;
    eventId: string;
    text: string;
    ts: number;
  }
  | {
    kind: 'brain_state';
    serverId: string;
    sessionName: string;
    state: string;
    ts: number;
  }
  | { kind: 'server_state'; serverId: string; online: boolean; ts: number }
  | {
    kind: 'ask_answer_resolved';
    serverId: string;
    ownerUserId?: string;
    isPrivate: boolean;
    item: AskAnswerResolvedItem;
  }
  | {
    kind: 'notification';
    userId: string;
    eventId: string;
    questionEventId?: string;
    questionEventIdHash?: string;
    title: string;
    body: string;
    notificationType?: PushNotificationType;
    serverId?: string;
    session?: string;
    toolUseId?: string;
    taskId?: string;
    eventType?: string;
    ts: number;
  }
  | {
    kind: 'push_stream';
    userId: string;
    eventId: string;
    title: string;
    body: string;
    notificationType?: PushNotificationType;
    badge?: number;
    data?: Record<string, string>;
    ts: number;
  }
  | {
    kind: 'push_credential_revoked';
    userId: string;
    keyId?: string;
    allApiKeys?: boolean;
    ts: number;
  }
  | { kind: 'access_changed'; userId?: string; serverId?: string; ts: number }
  | ({ kind: 'cloud_doc_updated' } & CloudDocUpdatedEvent)
  | {
    kind: 'cloud_doc_live_op_dispatch';
    opId: string;
    docId: string;
    actorUserId: string;
    targetPodId: string;
    targetConnId: string;
    editorSessionKey: string;
    editorRoomId: string;
    editorGeneration: number;
    sheetName: string;
    cellRef: string;
    value: string | number;
    dispatchDeadlineAt: number;
    ts: number;
  }
  | {
    kind: 'cloud_doc_live_op_event';
    opId: string;
    docId: string;
    status: string;
    ts: number;
  }
  | { kind: 'cloud_doc_access_changed'; docIds: string[]; ts: number }
  | { kind: 'cloud_skill_docs_invalidated'; userIds: string[]; ts: number }
  | { kind: 'quick_data_updated'; userId: string; version?: string; ts: number }
  | {
    kind: 'recent_topics_updated';
    userId: string;
    action: RecentTopicsUpdatedAction;
    topicId?: string;
    serverId?: string | null;
    sessionName?: string | null;
    ts: number;
  }
  | { kind: 'live_activity_prefs_changed'; userId: string; ts: number }
  | ({ kind: 'server_doc_updated' } & ServerDocUpdatedEvent);

export const CLOUD_DOC_ACCESS_REVALIDATE_MAX_INTERVAL_MS = 60_000;
export const CLOUD_DOC_ACCESS_REVALIDATE_INTERVAL_MS = 30_000;
export const CLOUD_DOC_ACCESS_REVALIDATE_TIMEOUT_MS = 10_000;
const CLOUD_DOC_REVALIDATE_CONCURRENCY = 8;
const RECONNECT_INITIAL_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const MAX_MUTED_IDS = 1000;
const MAX_NOTIFICATION_EVENT_ID_BYTES = 128;
const MAX_NOTIFICATION_TITLE_CHARS = 200;
const MAX_NOTIFICATION_DATA_FIELD_CHARS = 256;
const MAX_NOTIFICATION_ID_FIELD_CHARS = 512;
const MAX_NOTIFICATION_RECOMMENDED_ANSWER_BYTES = 512;
const MAX_NOTIFICATION_RECOMMENDED_LABEL_CHARS = 80;
const EXACT_PUSH_STREAM_DATA_KEYS = new Set([
  'serverId',
  'session',
  'taskId',
  'type',
  'toolUseId',
  'interactive',
  'userId',
  'serverOrigin',
  'replyAuth',
  'actionId',
  'actionType',
  'deviceId',
  'expiresAt',
]);
const ALLOWED_PUSH_STREAM_DATA_KEYS = new Set([
  ...EXACT_PUSH_STREAM_DATA_KEYS,
  'serverName',
  'tag',
  'recommendedAnswer',
  'recommendedLabel',
]);
const utf8Encoder = new TextEncoder();

function boundNotificationEventId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) return `evt_${Date.now()}`;
  if (utf8Encoder.encode(trimmed).length <= MAX_NOTIFICATION_EVENT_ID_BYTES) {
    return trimmed;
  }
  const digest = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 32);
  return `evt_${digest}`;
}

function sanitizePushStreamData(data: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const key of ALLOWED_PUSH_STREAM_DATA_KEYS) {
    const val = data[key];
    if (typeof val !== 'string' || !val) continue;
    if (EXACT_PUSH_STREAM_DATA_KEYS.has(key)) {
      // Never mutate routing/identity/auth strings with display ellipsis: preserve exact characters or omit if over budget.
      if (val.length <= MAX_NOTIFICATION_ID_FIELD_CHARS) {
        out[key] = val;
      }
      continue;
    }
    if (key === 'recommendedAnswer') {
      if (utf8Encoder.encode(val).length <= MAX_NOTIFICATION_RECOMMENDED_ANSWER_BYTES) {
        out[key] = val;
      }
      continue;
    }
    if (key === 'recommendedLabel') {
      out[key] = truncateGlobalBrainText(val, MAX_NOTIFICATION_RECOMMENDED_LABEL_CHARS);
      continue;
    }
    out[key] = truncateGlobalBrainText(val, MAX_NOTIFICATION_DATA_FIELD_CHARS);
  }
  if (!out.toolUseId) {
    delete out.interactive;
    delete out.recommendedAnswer;
    delete out.recommendedLabel;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function serializeBoundedPushEnvelope<T extends { title: string; body: string }>(
  obj: T,
  maxBytes: number = GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
): string {
  let boundedJson = serializeBoundedPgNotifyPayload(obj, 'body', maxBytes);
  if (utf8Encoder.encode(boundedJson).length <= maxBytes) {
    return boundedJson;
  }
  const emptyBodyObj: T = { ...obj, body: '' };
  boundedJson = serializeBoundedPgNotifyPayload(emptyBodyObj, 'title', maxBytes);
  if (utf8Encoder.encode(boundedJson).length <= maxBytes) {
    return boundedJson;
  }
  return JSON.stringify({ ...emptyBodyObj, title: truncateGlobalBrainText(obj.title, 48) });
}

function safeSendWs(ws: WebSocket, frame: GlobalTaskServerFrame): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // Socket closed between check and send; close handler cleans it up.
  }
}

class DocSubscribeRetryTxError extends Error {
  constructor() {
    super('doc_subscribe_retry_tx');
  }
}

class DocSubscribeAbortTxError extends Error {
  constructor() {
    super('doc_subscribe_abort_tx');
  }
}

async function runCloudDocSubInTx<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  if (typeof db.transaction === 'function') {
    return db.transaction(fn);
  }
  return fn(db);
}

export class GlobalTaskHub {
  private clients = new Map<WebSocket, ClientSubscription>();
  private docWsClients = new Map<WebSocket, DocWsSubscription>();
  private readonly podId = randomUUID().slice(0, 12);
  private serverDocAccessVerifier: ServerDocAccessVerifier | null = null;
  private listenerClient: {
    on(event: string, fn: (...args: any[]) => void): void;
    query(sql: string): Promise<unknown>;
    end(): Promise<void>;
  } | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private liveOpSweepTimer: ReturnType<typeof setInterval> | null = null;
  private cloudDocRevalidateTimer: ReturnType<typeof setInterval> | null = null;
  private cloudDocRevalidateIntervalMs = CLOUD_DOC_ACCESS_REVALIDATE_INTERVAL_MS;
  private cloudDocRevalidateTimeoutMs = CLOUD_DOC_ACCESS_REVALIDATE_TIMEOUT_MS;
  private inFlightDocRevalidations = new Map<string, Promise<unknown>>();
  private cloudDocAclEpoch = new Map<string, number>();
  private globalCloudDocAclEpoch = 0;
  private liveOpConfig: {
    db: Database;
    storage: CloudDocStorage;
    env?: Env;
    onTriggerForcesave?: (documentKey: string, opId: string) => Promise<void>;
    onBeforeDispatchSend?: (opId: string) => Promise<boolean>;
  } | null = null;
  private liveActivityConfig: { db: Database; env: Env } | null = null;
  private liveOpWaiters = new Map<string, Set<(status: string) => void>>();
  private reconnectAttempts = 0;
  private hasConnectedPgBefore = false;
  private running = false;
  private startGeneration = 0;
  private pgListening = false;
  private connectionString: string | undefined;
  private db: Database | undefined;
  private pushStreamTarget: PushStreamHub;
  private globalInvalidationEpoch = 0;
  private userInvalidationEpoch = new Map<string, number>();
  private nextAclResolveSeq = 0;
  private inFlightUserAclChecks = new Map<string, { epochKey: string; promise: Promise<ResolvedLiveUserAcl> }>();
  private readonly taskNotifyQueues = new Map<string, Promise<void>>();

  constructor(options?: { pushStreamHub?: PushStreamHub; podId?: string }) {
    this.pushStreamTarget = options?.pushStreamHub ?? pushStreamHub;
    if (options?.podId) {
      (this as unknown as { podId: string }).podId = options.podId;
    }
  }

  get currentPodId(): string {
    return this.podId;
  }

  configureCloudDocLiveOps(cfg: {
    db: Database;
    storage: CloudDocStorage;
    env?: Env;
    onTriggerForcesave?: (documentKey: string, opId: string) => Promise<void>;
    onBeforeDispatchSend?: (opId: string) => Promise<boolean>;
  }): void {
    this.liveOpConfig = cfg;
    if (!this.db) this.db = cfg.db;
    if (this.running && !this.liveOpSweepTimer) {
      this.startLiveOpSweepTimer();
    }
  }

  configureLiveActivity(cfg: { db: Database; env: Env }): void {
    this.liveActivityConfig = cfg;
    if (!this.db) this.db = cfg.db;
  }

  private startLiveOpSweepTimer(): void {
    if (this.liveOpSweepTimer) return;
    this.liveOpSweepTimer = setInterval(() => {
      void this.runCloudDocLiveOpSweep().catch((err) => {
        logger.warn({ err }, 'Cloud doc live ops sweep failed');
      });
    }, CLOUD_DOC_LIVE_OP_SWEEP_INTERVAL_MS);
    this.liveOpSweepTimer.unref?.();
  }

  private bumpCloudDocAclEpoch(docIds?: readonly string[]): void {
    if (!docIds || docIds.length === 0) {
      this.globalCloudDocAclEpoch += 1;
      return;
    }
    for (const rawId of docIds) {
      const id = rawId.trim();
      if (!id) continue;
      this.cloudDocAclEpoch.set(id, (this.cloudDocAclEpoch.get(id) ?? 0) + 1);
    }
  }

  private getCloudDocAclEpochKey(docId: string): string {
    return `${this.globalCloudDocAclEpoch}:${this.cloudDocAclEpoch.get(docId) ?? 0}`;
  }

  private serializeCloudDocAccessChangedChunks(docIds: readonly string[], ts: number): string[] {
    const chunks: string[] = [];
    let current: string[] = [];
    for (const id of docIds) {
      const candidate = [...current, id];
      const payload = JSON.stringify({
        kind: 'cloud_doc_access_changed',
        docIds: candidate,
        ts,
      } satisfies Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_doc_access_changed' }>);
      if (Buffer.byteLength(payload, 'utf8') <= GLOBAL_TASK_PG_NOTIFY_MAX_BYTES) {
        current = candidate;
        continue;
      }
      if (current.length > 0) {
        chunks.push(JSON.stringify({
          kind: 'cloud_doc_access_changed',
          docIds: current,
          ts,
        } satisfies Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_doc_access_changed' }>));
        current = [];
      }
      const singlePayload = JSON.stringify({
        kind: 'cloud_doc_access_changed',
        docIds: [id],
        ts,
      } satisfies Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_doc_access_changed' }>);
      if (Buffer.byteLength(singlePayload, 'utf8') <= GLOBAL_TASK_PG_NOTIFY_MAX_BYTES) {
        current = [id];
      }
    }
    if (current.length > 0) {
      chunks.push(JSON.stringify({
        kind: 'cloud_doc_access_changed',
        docIds: current,
        ts,
      } satisfies Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_doc_access_changed' }>));
    }
    return chunks;
  }

  private startCloudDocRevalidateTimer(): void {
    if (this.cloudDocRevalidateTimer) return;
    this.cloudDocRevalidateTimer = setInterval(() => {
      void this.revalidateCloudDocSubscribers(undefined, undefined, { skipInFlight: true }).catch((err) => {
        logger.warn({ err }, 'Cloud doc periodic access revalidation failed');
      });
    }, this.cloudDocRevalidateIntervalMs);
    this.cloudDocRevalidateTimer.unref?.();
  }

  /** Test/runtime override bounded by CLOUD_DOC_ACCESS_REVALIDATE_MAX_INTERVAL_MS (<= 60s). */
  setCloudDocAccessRevalidateIntervalMs(intervalMs: number): void {
    const bounded = Math.max(25, Math.min(CLOUD_DOC_ACCESS_REVALIDATE_MAX_INTERVAL_MS, Math.trunc(intervalMs)));
    this.cloudDocRevalidateIntervalMs = bounded;
    if (this.cloudDocRevalidateTimer) {
      clearInterval(this.cloudDocRevalidateTimer);
      this.cloudDocRevalidateTimer = null;
      if (this.running) {
        this.startCloudDocRevalidateTimer();
      }
    }
  }

  /** Test/runtime override for bounded per-doc revalidation timeout. */
  setCloudDocAccessRevalidateTimeoutMs(timeoutMs: number): void {
    this.cloudDocRevalidateTimeoutMs = Math.max(10, Math.min(CLOUD_DOC_ACCESS_REVALIDATE_MAX_INTERVAL_MS, Math.trunc(timeoutMs)));
  }

  async runCloudDocLiveOpSweep(): Promise<void> {
    if (!this.liveOpConfig) return;
    const transitioned = await reconcileStaleCloudDocLiveOps(
      this.liveOpConfig.db,
      this.liveOpConfig.storage,
      null,
      this.liveOpConfig.env,
    );
    for (const row of transitioned) {
      await this.notifyCloudDocLiveOpEvent(this.liveOpConfig.db, {
        opId: row.op_id,
        docId: row.doc_id,
        status: row.status,
      });
    }
  }

  setServerDocAccessVerifier(verifier: ServerDocAccessVerifier | null): void {
    this.serverDocAccessVerifier = verifier;
  }

  isPgListening(): boolean {
    return this.pgListening;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  async start(connectionString?: string, db?: Database): Promise<void> {
    this.connectionString = connectionString;
    if (db) this.db = db;
    this.running = true;
    this.startCloudDocRevalidateTimer();
    if (this.liveOpConfig) {
      this.startLiveOpSweepTimer();
    }
    const gen = ++this.startGeneration;
    if (!connectionString) {
      this.pgListening = false;
      return;
    }
    await this.connectPgListener(gen);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.startGeneration += 1;
    this.pgListening = false;
    this.inFlightUserAclChecks.clear();
    this.userInvalidationEpoch.clear();
    this.taskNotifyQueues.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.liveOpSweepTimer) {
      clearInterval(this.liveOpSweepTimer);
      this.liveOpSweepTimer = null;
    }
    if (this.cloudDocRevalidateTimer) {
      clearInterval(this.cloudDocRevalidateTimer);
      this.cloudDocRevalidateTimer = null;
    }
    this.inFlightDocRevalidations.clear();
    this.cloudDocAclEpoch.clear();
    this.globalCloudDocAclEpoch = 0;
    const client = this.listenerClient;
    this.listenerClient = null;
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
    for (const [ws, sub] of [...this.clients]) {
      this.clearClientExpiryTimer(sub);
      this.clients.delete(ws);
      try { ws.close(1001, 'server shutting down'); } catch { /* ignore */ }
    }
    for (const [ws] of [...this.docWsClients]) {
      this.docWsClients.delete(ws);
      try { ws.close(1001, 'server shutting down'); } catch { /* ignore */ }
    }
  }

  private async connectPgListener(gen: number): Promise<void> {
    if (!this.running || gen !== this.startGeneration || !this.connectionString) return;
    try {
      const pgModule = await import('pg');
      if (!this.running || gen !== this.startGeneration) return;
      const driver = (pgModule as {
        default?: { Client: new (opts: { connectionString: string }) => NonNullable<GlobalTaskHub['listenerClient']> };
        Client?: new (opts: { connectionString: string }) => NonNullable<GlobalTaskHub['listenerClient']>;
      }).default ?? (pgModule as unknown as { Client: new (opts: { connectionString: string }) => NonNullable<GlobalTaskHub['listenerClient']> });

      const client = new driver.Client!({ connectionString: this.connectionString });
      this.listenerClient = client;

      client.on('notification', (msg: { channel?: string; payload?: string }) => {
        if (msg.channel !== GLOBAL_TASK_NOTIFY_CHANNEL || !msg.payload) return;
        void this.handleNotifyPayload(msg.payload).catch((err) => {
          logger.warn({ err }, 'Failed handling global task pg_notify payload');
        });
      });

      const closeListenerClient = (target: NonNullable<GlobalTaskHub['listenerClient']>, context: string): void => {
        try {
          void Promise.resolve(target.end()).catch((err: unknown) => {
            logger.warn({ err, context }, 'Failed closing global task LISTEN client');
          });
        } catch (err) {
          logger.warn({ err, context }, 'Failed closing global task LISTEN client');
        }
      };

      const onDisconnect = () => {
        if (this.listenerClient === client) {
          this.listenerClient = null;
          this.pgListening = false;
          closeListenerClient(client, 'disconnect');
          this.schedulePgReconnect(gen);
        }
      };

      client.on('error', (err: unknown) => {
        logger.warn({ err }, 'Global task LISTEN connection error');
        onDisconnect();
      });
      client.on('end', () => {
        onDisconnect();
      });

      await (client as unknown as { connect(): Promise<void> }).connect();
      if (!this.running || gen !== this.startGeneration) {
        try { await client.end(); } catch { /* ignore */ }
        return;
      }
      await client.query(`LISTEN ${GLOBAL_TASK_NOTIFY_CHANNEL}`);
      this.pgListening = true;
      this.reconnectAttempts = 0;
      const isReconnect = this.hasConnectedPgBefore;
      this.hasConnectedPgBefore = true;
      if (isReconnect || this.clients.size > 0 || this.docWsClients.size > 0) {
        void this.broadcastDocResync().catch((err) => {
          logger.warn({ err }, 'Failed broadcasting doc.resync after PG LISTEN reconnect');
        });
      }
    } catch (err) {
      this.pgListening = false;
      this.listenerClient = null;
      logger.warn({ err }, 'Global task PG LISTEN setup failed — using in-process dispatch until reconnect');
      this.schedulePgReconnect(gen);
    }
  }

  private schedulePgReconnect(gen: number): void {
    if (!this.running || gen !== this.startGeneration || !this.connectionString) return;
    if (this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectPgListener(gen);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async handleConnection(
    ws: WebSocket,
    userId: string,
    db: Database,
    sessionEpoch = 0,
    companion?: CompanionCredentialRecord,
  ): Promise<void> {
    if (!this.db) this.db = db;
    const sub: ClientSubscription = {
      ws,
      connId: randomUUID().slice(0, 12),
      userId,
      db,
      sessionEpoch,
      ...(companion ? {
        companion: companion.provenance,
        ...(companion.targetIssuedAt !== undefined ? { targetIssuedAt: companion.targetIssuedAt } : {}),
      } : {}),
      invalidationEpoch: 0,
      effectiveAclGeneration: 0,
      latestAclSeq: 0,
      snapshotSeq: 0,
      filterRevision: 0,
      publishedFilterRevision: -1,
      hasReceivedFilter: false,
      inFlightSnapshot: null,
      initialSnapshotSent: false,
      accessByServer: new Map(),
      publishedAccessByServer: new Map(),
      mutedServerIds: new Set<string>(),
      mutedProjectKeys: new Set<string>(),
      expiryTimer: null,
      docSubs: new Map(),
      docSubSeq: new Map(),
      docSubMutations: new Map(),
    };
    this.clients.set(ws, sub);

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === GLOBAL_TASK_MODE_MSG.PING) {
        safeSendWs(ws, { type: GLOBAL_TASK_MODE_MSG.PONG });
        const now = Date.now();
        if (sub.docSubs.size && now - (sub.lastDocHeartbeat ?? 0) >= 60_000) {
          sub.lastDocHeartbeat = now;
          for (const [docId, meta] of sub.docSubs) {
            const seq = sub.docSubSeq.get(docId);
            if (seq !== undefined) {
              void this.handleDocSubscribe(sub, docId, meta, seq).catch((err) => {
                logger.warn({ err, userId, docId }, 'Failed renewing cloud document subscription');
              });
            }
          }
        }
        return;
      }
      if (msg.type === GLOBAL_TASK_MODE_MSG.SET_FILTER) {
        const rawMuted = Array.isArray(msg.mutedServerIds) ? msg.mutedServerIds : [];
        const nextMuted = new Set<string>();
        for (const item of rawMuted) {
          if (typeof item === 'string' && item.trim()) {
            nextMuted.add(item.trim());
            if (nextMuted.size >= MAX_MUTED_IDS) break;
          }
        }
        sub.mutedServerIds = nextMuted;
        const rawMutedProjects = Array.isArray(msg.mutedProjectKeys) ? msg.mutedProjectKeys : [];
        const nextMutedProjects = new Set<string>();
        for (const item of rawMutedProjects) {
          if (typeof item === 'string' && item.trim()) {
            nextMutedProjects.add(item.trim());
            if (nextMutedProjects.size >= MAX_MUTED_IDS) break;
          }
        }
        sub.mutedProjectKeys = nextMutedProjects;
        sub.hasReceivedFilter = true;
        sub.filterRevision += 1;
        void this.sendSnapshotToClient(sub).catch((err) => {
          logger.warn({ err, userId }, 'Failed to refresh snapshot after set_filter');
        });
        return;
      }
      if (msg.type === GLOBAL_TASK_MODE_MSG.REFRESH) {
        void this.sendSnapshotToClient(sub).catch((err) => {
          logger.warn({ err, userId }, 'Failed to refresh snapshot');
        });
        return;
      }
      if (msg.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE) {
        const docId = typeof msg.docId === 'string' ? msg.docId.trim() : '';
        if (!docId) return;
        const seq = (sub.docSubSeq.get(docId) ?? 0) + 1;
        sub.docSubSeq.set(docId, seq);
        const meta: CloudDocSubMeta = {
          editorGeneration: typeof msg.editorGeneration === 'number' && Number.isFinite(msg.editorGeneration)
            ? Math.trunc(msg.editorGeneration)
            : 0,
          editorSessionKey: typeof msg.editorSessionKey === 'string' && msg.editorSessionKey.trim()
            ? msg.editorSessionKey.trim()
            : null,
          editorSessionToken: typeof msg.editorSessionToken === 'string' && msg.editorSessionToken.trim()
            ? msg.editorSessionToken.trim()
            : null,
          editorRoomId: null,
          engine: typeof msg.engine === 'string' ? msg.engine : null,
          mode: typeof msg.mode === 'string' ? msg.mode : null,
          role: null,
        };
        void this.handleDocSubscribe(sub, docId, meta, seq).catch((err) => {
          logger.warn({ err, userId, docId }, 'Failed handling cloud_doc.subscribe');
        });
        return;
      }
      if (msg.type === GLOBAL_TASK_MODE_MSG.DOC_UNSUBSCRIBE) {
        const docId = typeof msg.docId === 'string' ? msg.docId.trim() : '';
        if (!docId) return;
        if (msg.releaseSession === true) {
          const cfg = this.liveOpConfig;
          const token = typeof msg.editorSessionToken === 'string' && msg.editorSessionToken.length <= 8192 ? msg.editorSessionToken : null;
          const claims = verifyCloudDocEditorSessionToken(token, cfg?.env?.JWT_SIGNING_KEY);
          if (!cfg?.env || !claims || claims.docId !== docId || claims.userId !== sub.userId) return;
          const env = cfg.env;
          void this.enqueueDocSubMutation(sub, docId, async () => {
            const result = await releaseCloudDocEditorSession(sub.db, cfg.storage, env, claims, {
              collaboraSaving: msg.collaboraSaving === true,
            });
            if (sub.docSubs.get(docId)?.editorSessionToken === token) sub.docSubs.delete(docId);
            for (const op of result.ops) {
              void this.notifyCloudDocLiveOpEvent(sub.db, { opId: op.op_id, docId: op.doc_id, status: op.status }).catch(() => {});
            }
          }).catch((err) => logger.warn({ err, docId }, 'Failed releasing cloud document editor session'));
          return;
        }
        const seq = (sub.docSubSeq.get(docId) ?? 0) + 1;
        sub.docSubSeq.set(docId, seq);
        const departing = sub.docSubs.get(docId);
        sub.docSubs.delete(docId);
        void this.enqueueDocSubMutation(sub, docId, async () => {
          if (sub.docSubSeq.get(docId) !== seq) return;
          try {
            await deleteCloudDocLiveSocket(sub.db, this.podId, sub.connId, docId);
          } catch (err) {
            logger.warn({ err, docId }, 'Failed deleting cloud document live socket on unsubscribe');
          }
          if (departing) this.scheduleDisconnectedEditorRelease(sub, docId, departing);
        }).catch((err) => logger.warn({ err, docId }, 'Failed cleaning up cloud document subscription'));
        return;
      }
      if (msg.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK) {
        const docId = typeof msg.docId === 'string' ? msg.docId.trim() : '';
        const opId = typeof msg.opId === 'string' ? msg.opId.trim() : '';
        const editorGeneration = typeof msg.editorGeneration === 'number' && Number.isFinite(msg.editorGeneration)
          ? Math.trunc(msg.editorGeneration)
          : -1;
        const applied = msg.applied === true;
        const reason = typeof msg.reason === 'string' && msg.reason.trim() ? msg.reason.trim() : undefined;
        if (!docId || !opId || editorGeneration < 0) return;
        void this.handleDocLiveAck(sub, { docId, opId, editorGeneration, applied, reason }).catch((err) => {
          logger.warn({ err, userId, docId, opId }, 'Failed handling cloud_doc.live_ack');
        });
      }
    });

    const cleanup = () => {
      this.clearClientExpiryTimer(sub);
      const wasConnected = this.clients.delete(ws);
      if (sub.docSubs.size > 0) {
        if (wasConnected) {
          for (const [docId, meta] of sub.docSubs) this.scheduleDisconnectedEditorRelease(sub, docId, meta);
        }
        sub.docSubs.clear();
        // The socket disappears immediately. A token-bound editor gets a reconnect grace period.
        void deleteCloudDocLiveSocketsForConn(sub.db, this.podId, sub.connId).catch(() => {});
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    try {
      await this.sendSnapshotToClient(sub);
    } catch (err) {
      logger.warn({ err, userId }, 'Initial global-tasks snapshot send failed');
    }
  }

  private scheduleDisconnectedEditorRelease(sub: ClientSubscription, docId: string, meta: CloudDocSubMeta): void {
    const cfg = this.liveOpConfig;
    const env = cfg?.env;
    if (!cfg || !env || meta.mode !== 'edit' || !meta.editorRoomId) return;
    const claims = verifyCloudDocEditorSessionToken(meta.editorSessionToken, env.JWT_SIGNING_KEY);
    if (!claims || claims.docId !== docId || claims.userId !== sub.userId) return;
    const generation = this.startGeneration;
    const timer = setTimeout(() => {
      if (this.startGeneration !== generation) return;
      void releaseCloudDocEditorSession(sub.db, cfg.storage, env, claims, { disconnected: true })
        .then(({ ops }) => Promise.all(ops.map((op) => this.notifyCloudDocLiveOpEvent(sub.db, {
          opId: op.op_id, docId: op.doc_id, status: op.status,
        }))))
        .catch((err) => logger.warn({ err, docId }, 'Failed releasing disconnected cloud document editor'));
    }, CLOUD_DOC_EDITOR_RECONNECT_GRACE_MS);
    timer.unref?.();
  }

  private async verifyUserCloudDocLiveAccess(
    db: Database,
    userId: string,
    sessionEpoch: number,
    docId: string,
  ): Promise<{ allowed: true; role: CloudDocShareRole; docVersion: number; saveSeq: number } | { allowed: false }> {
    const userAccess = await loadUserAccess(db, userId);
    const decision = evaluateUserAccess(userAccess, undefined);
    if (!decision.ok || userAccess?.passwordMustChange) {
      return { allowed: false };
    }
    if (userAccess && userAccess.sessionsValidAfter > 0 && sessionEpoch < userAccess.sessionsValidAfter) {
      return { allowed: false };
    }
    const access = await resolveCloudDocAccess(db, docId, userId);
    if (!access.allowed) {
      return { allowed: false };
    }
    return {
      allowed: true,
      role: access.role,
      docVersion: parseCloudDocVersion(access.doc.doc_version) ?? 1,
      saveSeq: Number(access.doc.save_seq ?? 0) || 0,
    };
  }

  private enqueueDocSubMutation<T>(
    sub: ClientSubscription,
    docId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = sub.docSubMutations.get(docId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    sub.docSubMutations.set(docId, tail);
    void tail.then(() => {
      if (sub.docSubMutations.get(docId) === tail) {
        sub.docSubMutations.delete(docId);
      }
    });
    return next;
  }

  private async enforceSubscriptionDocAccess(
    sub: ClientSubscription,
    docId: string,
    db: Database,
    options?: { subscribeMeta?: CloudDocSubMeta; expectedSeq?: number; isCancelled?: () => boolean },
  ): Promise<
    | { allowed: true; role: CloudDocShareRole; downgraded: boolean; docVersion: number; saveSeq: number; aclEpochKey: string }
    | { allowed: false; stale?: boolean }
  > {
    return this.enqueueDocSubMutation(sub, docId, () =>
      this.enforceSubscriptionDocAccessLocked(sub, docId, db, options),
    );
  }

  private async enforceSubscriptionDocAccessLocked(
    sub: ClientSubscription,
    docId: string,
    db: Database,
    options?: {
      subscribeMeta?: CloudDocSubMeta;
      expectedSeq?: number;
      isCancelled?: () => boolean;
      deferSideEffects?: boolean;
    },
  ): Promise<
    | {
        allowed: true;
        role: CloudDocShareRole;
        downgraded: boolean;
        docVersion: number;
        saveSeq: number;
        aclEpochKey: string;
        downgradedMeta?: CloudDocSubMeta;
      }
    | { allowed: false; stale?: boolean; pendingRevoke?: boolean }
  > {
    if (options?.isCancelled?.() || sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) {
      return { allowed: false, stale: true };
    }
    const checkSeq = options?.expectedSeq ?? sub.docSubSeq.get(docId);
    let live: { allowed: true; role: CloudDocShareRole; docVersion: number; saveSeq: number } | { allowed: false } | null = null;
    let validatedEpochKey = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const aclEpochBefore = this.getCloudDocAclEpochKey(docId);
      const res = await this.verifyUserCloudDocLiveAccess(db, sub.userId, sub.sessionEpoch, docId);
      if (options?.isCancelled?.() || sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) {
        return { allowed: false, stale: true };
      }
      if (checkSeq !== undefined && sub.docSubSeq.get(docId) !== checkSeq) {
        return { allowed: false, stale: true };
      }
      if (this.getCloudDocAclEpochKey(docId) !== aclEpochBefore) {
        continue;
      }
      live = res;
      validatedEpochKey = aclEpochBefore;
      break;
    }
    if (!live) {
      return { allowed: false, stale: true };
    }
    const currentMeta = options?.subscribeMeta ?? sub.docSubs.get(docId);
    if (!currentMeta) {
      return { allowed: false, stale: true };
    }

    if (!live.allowed) {
      if (!options?.deferSideEffects) {
        // Emit revocation and remove from active subscriptions BEFORE awaiting DB cleanup
        // so a slow/timed-out DB delete never swallows CLOUD_DOC_ACCESS_CHANGED.
        sub.docSubs.delete(docId);
        if (sub.ws.readyState === WebSocket.OPEN && this.clients.has(sub.ws)) {
          safeSendWs(sub.ws, {
            type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED,
            docId,
            allowed: false,
            reason: 'share_revoked',
          });
        }
      }
      await deleteCloudDocLiveSocket(db, this.podId, sub.connId, docId).catch(() => {});
      if (options?.deferSideEffects && this.getCloudDocAclEpochKey(docId) !== validatedEpochKey) {
        throw new DocSubscribeRetryTxError();
      }
      return { allowed: false, ...(options?.deferSideEffects ? { pendingRevoke: true } : {}) };
    }

    const wasEditOrEditor = currentMeta.mode === 'edit' || currentMeta.role === 'editor';
    if (live.role !== 'editor' && wasEditOrEditor) {
      const downgradedMeta: CloudDocSubMeta = {
        ...currentMeta,
        mode: 'view',
        role: live.role,
        editorRoomId: null,
        editorSessionToken: null,
      };
      if (!options?.deferSideEffects) {
        // Emit downgrade and update in-memory mode BEFORE awaiting DB cleanup so
        // a slow/timed-out DB upsert never swallows CLOUD_DOC_ACCESS_CHANGED.
        sub.docSubs.set(docId, downgradedMeta);
        if (sub.ws.readyState === WebSocket.OPEN && this.clients.has(sub.ws)) {
          safeSendWs(sub.ws, {
            type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED,
            docId,
            allowed: true,
            role: live.role,
            reason: 'role_downgraded',
          });
        }
      }
      const now = Date.now();
      await upsertCloudDocLiveSocket(db, {
        docId,
        podId: this.podId,
        connId: sub.connId,
        userId: sub.userId,
        role: live.role,
        editorGeneration: downgradedMeta.editorGeneration,
        editorSessionKey: downgradedMeta.editorSessionKey,
        editorRoomId: null,
        engine: downgradedMeta.engine,
        mode: 'view',
        expiresAt: now + CLOUD_DOC_EDITOR_ACTIVE_TTL_MS,
        lastSeenAt: now,
      }).catch(() => {});
      if (options?.deferSideEffects && this.getCloudDocAclEpochKey(docId) !== validatedEpochKey) {
        throw new DocSubscribeRetryTxError();
      }
      return {
        allowed: true,
        role: live.role,
        downgraded: true,
        docVersion: live.docVersion,
        saveSeq: live.saveSeq,
        aclEpochKey: validatedEpochKey,
        ...(options?.deferSideEffects ? { downgradedMeta } : {}),
      };
    }

    if (!options?.deferSideEffects) {
      currentMeta.role = live.role;
    }
    return {
      allowed: true,
      role: live.role,
      downgraded: false,
      docVersion: live.docVersion,
      saveSeq: live.saveSeq,
      aclEpochKey: validatedEpochKey,
    };
  }

  private async handleDocSubscribe(
    sub: ClientSubscription,
    docId: string,
    meta: CloudDocSubMeta,
    seq: number,
  ): Promise<void> {
    if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws) || sub.docSubSeq.get(docId) !== seq) {
      return;
    }

    const claims = meta.mode === 'edit'
      ? verifyCloudDocEditorSessionToken(meta.editorSessionToken, this.liveOpConfig?.env?.JWT_SIGNING_KEY)
      : null;
    const editorClaims = claims && claims.docId === docId && claims.userId === sub.userId
      && (!meta.editorSessionKey || claims.sessionKey === meta.editorSessionKey) ? claims : null;
    const candidate = editorClaims
      ? await getCloudDocEditorSessionById(sub.db, docId, editorClaims.sessionKey, editorClaims.sessionId).catch(() => null)
      : null;

    // Unified single transactional decision + commit path under per-(connId, docId) serialization.
    // All candidate DB writes execute inside `runCloudDocSubInTx`; any concurrent ACL epoch bump or
    // post-upsert live-ACL mismatch rolls back the transaction before COMMIT so a second DB
    // connection never observes an uncommitted/stale `mode='edit'` row, and memory state / ACK
    // are only published after transaction commit succeeds.
    await this.enqueueDocSubMutation(sub, docId, async () => {
      let currentMeta = meta;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws) || sub.docSubSeq.get(docId) !== seq) {
          return;
        }
        try {
          const outcome = await runCloudDocSubInTx(sub.db, async (tx) => {
            const lockStatus = await lockCloudDocReadAclChainInTx(tx, docId);
            if (lockStatus === 'retry') {
              throw new DocSubscribeRetryTxError();
            }
            const access = await this.enforceSubscriptionDocAccessLocked(sub, docId, tx, {
              subscribeMeta: currentMeta,
              expectedSeq: seq,
              deferSideEffects: true,
            });
            if (!access.allowed) {
              return { kind: 'revoked' as const, pendingRevoke: access.pendingRevoke === true };
            }
            if (access.downgraded) {
              return {
                kind: 'downgraded' as const,
                role: access.role,
                downgradedMeta: access.downgradedMeta!,
                aclEpochKey: access.aclEpochKey,
              };
            }
            if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws) || sub.docSubSeq.get(docId) !== seq) {
              throw new DocSubscribeAbortTxError();
            }
            if (this.getCloudDocAclEpochKey(docId) !== access.aclEpochKey) {
              throw new DocSubscribeRetryTxError();
            }

            const commitNow = Date.now();
            const row = editorClaims && candidate
              ? await getCloudDocEditorSessionById(tx, docId, editorClaims.sessionKey, editorClaims.sessionId)
              : null;
            const editorSession = row && row.status !== 'closed' && row.room_id === editorClaims?.roomId
              && Number(row.expires_at) > commitNow ? row : null;
            let expiresAt = commitNow + CLOUD_DOC_EDITOR_ACTIVE_TTL_MS;
            if (editorSession && access.role === 'editor') {
              if (editorSession.engine === 'onlyoffice' && editorSession.status === 'room_active') {
                await verifyAndActivateCloudDocEditorSession(tx, {
                  docId, sessionKey: editorSession.session_key, sessionId: editorSession.session_id, now: commitNow,
                });
              } else if (editorSession.status === 'admitted') {
                // A page may subscribe before the editor loads. It cannot extend admission.
                expiresAt = Math.min(expiresAt, Number(editorSession.expires_at));
              }
            }
            const committedMeta: CloudDocSubMeta = {
              ...currentMeta,
              editorRoomId: editorSession?.room_id ?? null,
              editorSessionKey: editorSession?.session_key ?? meta.editorSessionKey,
              role: access.role,
            };
            await upsertCloudDocLiveSocket(tx, {
              docId,
              podId: this.podId,
              connId: sub.connId,
              userId: sub.userId,
              role: access.role,
              editorGeneration: committedMeta.editorGeneration,
              editorSessionKey: committedMeta.editorSessionKey,
              editorRoomId: committedMeta.editorRoomId,
              editorSessionId: editorSession?.session_id,
              engine: committedMeta.engine,
              mode: committedMeta.mode,
              expiresAt,
              lastSeenAt: commitNow,
            });

            if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws) || sub.docSubSeq.get(docId) !== seq) {
              throw new DocSubscribeAbortTxError();
            }
            if (this.getCloudDocAclEpochKey(docId) !== access.aclEpochKey) {
              throw new DocSubscribeRetryTxError();
            }
            const postUpsertLive = await this.verifyUserCloudDocLiveAccess(tx, sub.userId, sub.sessionEpoch, docId);
            if (!postUpsertLive.allowed || postUpsertLive.role !== access.role) {
              throw new DocSubscribeRetryTxError();
            }
            return {
              kind: 'ack' as const,
              committedMeta,
              docVersion: access.docVersion,
              saveSeq: access.saveSeq,
              aclEpochKey: access.aclEpochKey,
            };
          });

          if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws) || sub.docSubSeq.get(docId) !== seq) {
            sub.docSubs.delete(docId);
            await deleteCloudDocLiveSocket(sub.db, this.podId, sub.connId, docId).catch(() => {});
            return;
          }
          if (outcome.kind === 'revoked') {
            sub.docSubs.delete(docId);
            if (outcome.pendingRevoke) {
              safeSendWs(sub.ws, {
                type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED,
                docId,
                allowed: false,
                reason: 'share_revoked',
              });
            }
            return;
          }
          if (outcome.kind === 'downgraded') {
            if (this.getCloudDocAclEpochKey(docId) !== outcome.aclEpochKey) {
              currentMeta = outcome.downgradedMeta;
              continue;
            }
            sub.docSubs.set(docId, outcome.downgradedMeta);
            safeSendWs(sub.ws, {
              type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED,
              docId,
              allowed: true,
              role: outcome.role,
              reason: 'role_downgraded',
            });
            return;
          }

          if (this.getCloudDocAclEpochKey(docId) !== outcome.aclEpochKey) {
            currentMeta = outcome.committedMeta;
            continue;
          }
          sub.docSubs.set(docId, outcome.committedMeta);
          safeSendWs(sub.ws, {
            type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK,
            docId,
            docVersion: outcome.docVersion,
            saveSeq: outcome.saveSeq,
            ...(outcome.committedMeta.editorRoomId ? { editorRoomId: outcome.committedMeta.editorRoomId } : {}),
          });
          return;
        } catch (err) {
          if (err instanceof DocSubscribeRetryTxError) {
            continue;
          }
          if (err instanceof DocSubscribeAbortTxError) {
            sub.docSubs.delete(docId);
            return;
          }
          throw err;
        }
      }
      // Fail closed if concurrent invalidations continued through all retries
      sub.docSubs.delete(docId);
      await deleteCloudDocLiveSocket(sub.db, this.podId, sub.connId, docId).catch(() => {});
    });
  }

  async handleDocWsConnection(ws: WebSocket, claims: DocWsSocketClaims, db: Database): Promise<void> {
    if (!this.db) this.db = db;
    const sub: DocWsSubscription = { ws, db, claims };
    this.docWsClients.set(ws, sub);

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg?.type === GLOBAL_TASK_MODE_MSG.PING) {
        safeSendWs(ws, { type: GLOBAL_TASK_MODE_MSG.PONG });
      }
    });

    const cleanup = () => {
      this.docWsClients.delete(ws);
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    safeSendWs(ws, {
      type: GLOBAL_TASK_MODE_MSG.DOC_WS_OPEN,
      serverId: claims.serverId,
      path: claims.path,
      ts: Date.now(),
    });
  }

  async revalidateCloudDocSubscribers(
    dbOverride?: Database,
    docIds?: readonly string[],
    options?: { skipInFlight?: boolean; timeoutMs?: number },
  ): Promise<void> {
    const targetDocIds = docIds ? new Set(docIds.map((d) => d.trim()).filter(Boolean)) : null;
    if (targetDocIds && targetDocIds.size === 0) return;

    const tasks: Array<{ sub: ClientSubscription; docId: string; db: Database; itemKey: string }> = [];
    for (const sub of [...this.clients.values()]) {
      if (sub.docSubs.size === 0 || sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) {
        continue;
      }
      const activeDb = dbOverride ?? sub.db ?? this.db;
      if (!activeDb) continue;
      for (const docId of [...sub.docSubs.keys()]) {
        if (targetDocIds && !targetDocIds.has(docId)) continue;
        const itemKey = `${sub.connId}:${docId}`;
        if (options?.skipInFlight && this.inFlightDocRevalidations.has(itemKey)) {
          continue;
        }
        tasks.push({ sub, docId, db: activeDb, itemKey });
      }
    }
    if (tasks.length === 0) return;

    const itemTimeoutMs = options?.timeoutMs ?? this.cloudDocRevalidateTimeoutMs;
    let cursor = 0;
    const workerCount = Math.min(CLOUD_DOC_REVALIDATE_CONCURRENCY, tasks.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < tasks.length) {
          const item = tasks[cursor++];
          if (!item) break;
          if (options?.skipInFlight && this.inFlightDocRevalidations.has(item.itemKey)) {
            continue;
          }
          let timedOut = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const work = this.enforceSubscriptionDocAccess(item.sub, item.docId, item.db, {
            isCancelled: () => timedOut,
          })
            .catch((err) => {
              logger.warn({ err, docId: item.docId, userId: item.sub.userId }, 'Cloud doc revalidation failed');
            })
            .finally(() => {
              if (this.inFlightDocRevalidations.get(item.itemKey) === work) {
                this.inFlightDocRevalidations.delete(item.itemKey);
              }
            });
          this.inFlightDocRevalidations.set(item.itemKey, work);
          try {
            await Promise.race([
              work,
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  timedOut = true;
                  resolve();
                }, itemTimeoutMs);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
      }),
    );
  }

  async broadcastDocResync(dbOverride?: Database): Promise<void> {
    this.bumpCloudDocAclEpoch();
    const ts = Date.now();
    const frame: GlobalTaskServerFrame = { type: GLOBAL_TASK_MODE_MSG.DOC_RESYNC, ts };
    await this.revalidateCloudDocSubscribers(dbOverride);
    for (const sub of [...this.clients.values()]) {
      if (sub.docSubs.size > 0 && sub.ws.readyState === WebSocket.OPEN && this.clients.has(sub.ws)) {
        safeSendWs(sub.ws, frame);
      }
    }
    for (const sub of [...this.docWsClients.values()]) {
      if (sub.ws.readyState !== WebSocket.OPEN || !this.docWsClients.has(sub.ws)) continue;
      const activeDb = dbOverride ?? sub.db ?? this.db;
      if (!activeDb) continue;
      const allowed = await this.verifyServerDocLiveAcl(activeDb, sub.claims);
      if (!allowed) {
        this.docWsClients.delete(sub.ws);
        try { sub.ws.close(4003, 'share_revoked'); } catch { /* ignore */ }
        continue;
      }
      if (sub.ws.readyState === WebSocket.OPEN && this.docWsClients.has(sub.ws)) {
        safeSendWs(sub.ws, frame);
      }
    }
  }

  private clearClientExpiryTimer(sub: ClientSubscription): void {
    if (sub.expiryTimer) {
      clearTimeout(sub.expiryTimer);
      sub.expiryTimer = null;
    }
  }

  private scheduleClientExpiryTimer(sub: ClientSubscription, earliestExpiresAt: number | null): void {
    this.clearClientExpiryTimer(sub);
    if (earliestExpiresAt == null || !this.clients.has(sub.ws) || sub.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const rawDelay = Math.max(0, earliestExpiresAt - Date.now());
    const delay = Math.min(rawDelay, MAX_EXPIRY_TIMER_DELAY_MS);
    sub.expiryTimer = setTimeout(() => {
      sub.expiryTimer = null;
      if (!this.clients.has(sub.ws) || sub.ws.readyState !== WebSocket.OPEN) return;
      void this.syncSubscriptionsBatch([sub], true, true, true).catch(() => {});
    }, delay);
    sub.expiryTimer.unref?.();
  }

  private getUserEpochKey(userId: string): string {
    return `${this.globalInvalidationEpoch}:${this.userInvalidationEpoch.get(userId) ?? 0}`;
  }

  private bumpInvalidationScope(scope?: { userId?: string }): void {
    if (scope?.userId) {
      this.userInvalidationEpoch.set(scope.userId, (this.userInvalidationEpoch.get(scope.userId) ?? 0) + 1);
      this.inFlightUserAclChecks.delete(scope.userId);
      for (const sub of this.clients.values()) {
        if (sub.userId === scope.userId) sub.invalidationEpoch += 1;
      }
      return;
    }
    this.globalInvalidationEpoch += 1;
    this.inFlightUserAclChecks.clear();
    for (const sub of this.clients.values()) {
      sub.invalidationEpoch += 1;
    }
  }

  private resolveLiveUserAcl(db: Database, userId: string): Promise<ResolvedLiveUserAcl> {
    const epochKey = this.getUserEpochKey(userId);
    const existing = this.inFlightUserAclChecks.get(userId);
    if (existing && existing.epochKey === epochKey) {
      return existing.promise;
    }
    const aclSeq = ++this.nextAclResolveSeq;
    const promise = (async (): Promise<ResolvedLiveUserAcl> => {
      const userAccess = await loadUserAccess(db, userId);
      const decision = evaluateUserAccess(userAccess, undefined);
      if (!decision.ok) {
        return {
          allowed: false,
          accessMap: new Map(),
          earliestExpiresAt: null,
          epochKey,
          aclSeq,
          resolvedAt: Date.now(),
        };
      }
      const { accesses, earliestExpiresAt } = await resolveGlobalTaskAccessDetailsForUser(db, userId);
      return {
        allowed: true,
        accessMap: toClientAccessMap(accesses),
        earliestExpiresAt,
        epochKey,
        aclSeq,
        resolvedAt: Date.now(),
      };
    })();
    this.inFlightUserAclChecks.set(userId, { epochKey, promise });
    void promise.finally(() => {
      if (this.inFlightUserAclChecks.get(userId)?.promise === promise) {
        this.inFlightUserAclChecks.delete(userId);
      }
    }).catch(() => {});
    return promise;
  }

  /**
   * Single synchronous ACL commit path shared by snapshot fetches and broadcast re-checks.
   * Accepts updates only when `aclSeq >= sub.latestAclSeq` and always advances
   * `effectiveAclGeneration` when effective server/session permissions actually change.
   */
  private commitSubAccessMap(
    sub: ClientSubscription,
    nextMap: Map<string, ClientServerAccessEntry>,
    aclSeq: number,
    earliestExpiresAt: number | null,
  ): {
    accepted: boolean;
    diffFromPublished: { lost: boolean; gained: boolean };
    diffFromCurrent: { lost: boolean; gained: boolean };
  } {
    const diffFromPublished = diffClientAccessMaps(sub.publishedAccessByServer, nextMap);
    const diffFromCurrent = diffClientAccessMaps(sub.accessByServer, nextMap);
    if (aclSeq < sub.latestAclSeq) {
      return { accepted: false, diffFromPublished, diffFromCurrent };
    }
    if (diffFromCurrent.lost || diffFromCurrent.gained) {
      sub.effectiveAclGeneration += 1;
    }
    sub.accessByServer = cloneClientAccessMap(nextMap);
    sub.latestAclSeq = aclSeq;
    this.scheduleClientExpiryTimer(sub, earliestExpiresAt);
    return { accepted: true, diffFromPublished, diffFromCurrent };
  }

  private async sendSnapshotToClient(
    sub: ClientSubscription,
    opts?: { expectedEffectiveAclGeneration?: number; expectedInvalidationEpoch?: number },
  ): Promise<void> {
    if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) return;
    const expectedAclGen = opts?.expectedEffectiveAclGeneration ?? sub.effectiveAclGeneration;
    const expectedInvalidationEpoch = opts?.expectedInvalidationEpoch ?? sub.invalidationEpoch;
    if (sub.effectiveAclGeneration !== expectedAclGen || sub.invalidationEpoch !== expectedInvalidationEpoch) {
      return;
    }
    const startUserEpochKey = this.getUserEpochKey(sub.userId);
    const mySnapshotSeq = ++sub.snapshotSeq;
    const myQueryAclSeq = ++this.nextAclResolveSeq;
    const capturedFilterRev = sub.filterRevision;
    const capturedHasReceivedFilter = sub.hasReceivedFilter;
    const capturedMutedServers = [...sub.mutedServerIds].sort();
    const capturedMutedProjects = [...sub.mutedProjectKeys].sort();
    sub.inFlightSnapshot = {
      invalidationEpoch: expectedInvalidationEpoch,
      effectiveAclGeneration: expectedAclGen,
      filterRevision: capturedFilterRev,
      aclSeq: myQueryAclSeq,
    };
    let shouldReschedule = false;
    try {
      const { snapshot, accesses, earliestExpiresAt } = await listGlobalTaskSnapshotWithAccessForUser(
        sub.db,
        sub.userId,
        [...sub.mutedServerIds],
        [...sub.mutedProjectKeys],
      );
      const stillOpenAndUnreplaced = (
        this.clients.has(sub.ws)
        && sub.ws.readyState === WebSocket.OPEN
        && sub.snapshotSeq === mySnapshotSeq
        && sub.filterRevision === capturedFilterRev
      );
      const matchesEpochAndGen = (
        sub.invalidationEpoch === expectedInvalidationEpoch
        && this.getUserEpochKey(sub.userId) === startUserEpochKey
        && sub.effectiveAclGeneration === expectedAclGen
      );
      if (stillOpenAndUnreplaced && !matchesEpochAndGen) {
        shouldReschedule = true;
      } else if (stillOpenAndUnreplaced && matchesEpochAndGen) {
        if (earliestExpiresAt !== null && Date.now() >= earliestExpiresAt) {
          void this.syncSubscriptionsBatch([sub], true, true, true).catch(() => {});
        } else {
          const nextMap = toClientAccessMap(accesses);
          const commit = this.commitSubAccessMap(sub, nextMap, myQueryAclSeq, earliestExpiresAt);
          if (!commit.accepted && (commit.diffFromCurrent.lost || commit.diffFromCurrent.gained)) {
            shouldReschedule = true;
          } else {
            const publishedMap = commit.accepted ? nextMap : sub.accessByServer;
            sub.publishedAccessByServer = cloneClientAccessMap(publishedMap);
            sub.publishedFilterRevision = capturedFilterRev;
            sub.initialSnapshotSent = true;
            safeSendWs(sub.ws, {
              type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
              ...snapshot,
              filterConfirmed: capturedHasReceivedFilter,
              appliedFilter: {
                mutedServerIds: capturedMutedServers,
                mutedProjectKeys: capturedMutedProjects,
              },
            });
          }
        }
      }
    } finally {
      if (sub.snapshotSeq === mySnapshotSeq && sub.inFlightSnapshot?.aclSeq === myQueryAclSeq) {
        sub.inFlightSnapshot = null;
      }
    }
    if (shouldReschedule && this.clients.has(sub.ws) && sub.ws.readyState === WebSocket.OPEN && sub.filterRevision === capturedFilterRev) {
      await this.sendSnapshotToClient(sub);
    }
  }

  /**
   * Collect distinct active user IDs holding live Global Task Mode connections.
   */
  collectLiveUserIds(out: Set<string>): void {
    for (const sub of this.clients.values()) {
      if (sub.ws.readyState === WebSocket.OPEN) out.add(sub.userId);
    }
    for (const sub of this.docWsClients.values()) {
      if (sub.ws.readyState === WebSocket.OPEN && sub.claims.userId) {
        out.add(sub.claims.userId);
      }
    }
  }

  hasLiveUserSocket(userId: string): boolean {
    for (const sub of this.clients.values()) {
      if (sub.ws.readyState === WebSocket.OPEN && sub.userId === userId) return true;
    }
    for (const sub of this.docWsClients.values()) {
      if (sub.ws.readyState === WebSocket.OPEN && sub.claims.userId === userId) return true;
    }
    return false;
  }

  /**
   * Immediately close live Global Task Mode and doc WS sockets belonging to disabled/inactive accounts.
   */
  closeInactiveUserSockets(inactiveUserIds: ReadonlySet<string>): number {
    if (inactiveUserIds.size === 0) return 0;
    let closed = 0;
    for (const [ws, sub] of [...this.clients]) {
      if (!inactiveUserIds.has(sub.userId)) continue;
      this.clearClientExpiryTimer(sub);
      this.clients.delete(ws);
      closed += 1;
      try { ws.close(1008, 'account_inactive'); } catch { /* ignore */ }
    }
    for (const [ws, sub] of [...this.docWsClients]) {
      if (!sub.claims.userId || !inactiveUserIds.has(sub.claims.userId)) continue;
      this.docWsClients.delete(ws);
      closed += 1;
      try { ws.close(1008, 'account_inactive'); } catch { /* ignore */ }
    }
    return closed;
  }

  /**
   * Close Global Task Mode and authenticated doc WS sockets minted before `userValidAfter.get(userId)` (e.g. password reset/change).
   */
  closeBrowserSocketsForSessionReset(userValidAfter: ReadonlyMap<string, number>, reason = 'session_revoked'): number {
    if (userValidAfter.size === 0) return 0;
    let closed = 0;
    for (const [ws, sub] of [...this.clients]) {
      const minValidAfter = userValidAfter.get(sub.userId);
      if (minValidAfter === undefined || minValidAfter <= 0) continue;
      if (sub.sessionEpoch >= minValidAfter) continue;
      this.clearClientExpiryTimer(sub);
      this.clients.delete(ws);
      closed += 1;
      try { ws.close(4003, reason); } catch { /* ignore */ }
    }
    for (const [ws, sub] of [...this.docWsClients]) {
      const userId = sub.claims.userId;
      if (!userId) continue;
      const minValidAfter = userValidAfter.get(userId);
      if (minValidAfter === undefined || minValidAfter <= 0) continue;
      const svaEpoch = typeof sub.claims.sva === 'number' ? sub.claims.sva : null;
      const iatMs = typeof sub.claims.iat === 'number' ? sub.claims.iat * 1000 : null;
      const isStale = svaEpoch !== null
        ? svaEpoch < minValidAfter
        : iatMs !== null && iatMs < minValidAfter;
      if (!isStale) continue;
      this.docWsClients.delete(ws);
      closed += 1;
      try { ws.close(4003, reason); } catch { /* ignore */ }
    }
    return closed;
  }

  collectLiveCompanionConnections(): LiveCompanionConnectionEntry[] {
    const out: LiveCompanionConnectionEntry[] = [];
    for (const sub of this.clients.values()) {
      if (!sub.companion) continue;
      out.push({
        targetUserId: sub.userId,
        provenance: sub.companion,
        ...(sub.targetIssuedAt !== undefined ? { targetIssuedAt: sub.targetIssuedAt } : {}),
      });
    }
    for (const sub of this.docWsClients.values()) {
      if (!sub.claims.userId) continue;
      const parsed = parseCompanionTicketClaims(
        sub.claims as unknown as Record<string, unknown>,
        sub.claims.userId,
      );
      if (parsed.kind !== 'companion') continue;
      out.push({
        targetUserId: sub.claims.userId,
        provenance: parsed.provenance,
        ...(typeof sub.claims.iat === 'number' ? { targetIssuedAt: sub.claims.iat } : {}),
      });
    }
    return out;
  }

  closeCompanionSockets(filter: CompanionWsFilter, reason = COMPANION_REVOKED_WS_REASON): number {
    let closed = 0;
    for (const [ws, sub] of [...this.clients]) {
      if (!sub.companion) continue;
      if (!matchesCompanionFilter(
        { provenance: sub.companion, targetIssuedAt: sub.targetIssuedAt },
        sub.userId,
        filter,
      )) {
        continue;
      }
      this.clearClientExpiryTimer(sub);
      const wasConnected = this.clients.delete(ws);
      if (sub.docSubs.size > 0) {
        if (wasConnected) {
          for (const [docId, meta] of sub.docSubs) this.scheduleDisconnectedEditorRelease(sub, docId, meta);
        }
        sub.docSubs.clear();
        void deleteCloudDocLiveSocketsForConn(sub.db, this.podId, sub.connId).catch(() => {});
      }
      closed += 1;
      try { ws.close(ACCOUNT_WS_CLOSE_CODE, reason); } catch { /* ignore */ }
    }
    for (const [ws, sub] of [...this.docWsClients]) {
      const userId = sub.claims.userId ?? null;
      if (!userId) continue;
      const parsed = parseCompanionTicketClaims(
        sub.claims as unknown as Record<string, unknown>,
        userId,
      );
      if (parsed.kind !== 'companion') continue;
      if (!matchesCompanionFilter(
        {
          provenance: parsed.provenance,
          ...(typeof sub.claims.iat === 'number' ? { targetIssuedAt: sub.claims.iat } : {}),
        },
        userId,
        filter,
      )) {
        continue;
      }
      this.docWsClients.delete(ws);
      closed += 1;
      try { ws.close(ACCOUNT_WS_CLOSE_CODE, reason); } catch { /* ignore */ }
    }
    return closed;
  }

  /**
   * Re-sync a specific user's authorized servers and push a fresh filtered snapshot if access changed.
   */
  async refreshUserAuthorization(userId: string, pushSnapshotIfChanged = true): Promise<void> {
    const subs = [...this.clients.values()].filter((sub) => sub.userId === userId);
    if (subs.length === 0) return;
    await this.syncSubscriptionsBatch(subs, pushSnapshotIfChanged, pushSnapshotIfChanged, true);
  }

  /**
   * Re-sync clients when membership or server access for `serverId` / `userId` changes.
   */
  async notifyAccessChanged(
    db: Database | null,
    scope: { userId?: string; serverId?: string },
  ): Promise<void> {
    const activeDb = db ?? this.db ?? null;
    const envelope: GlobalTaskNotifyEnvelope = {
      kind: 'access_changed',
      ...(scope.userId ? { userId: scope.userId } : {}),
      ...(scope.serverId ? { serverId: scope.serverId } : {}),
      ts: Date.now(),
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope));
    if (!this.pgListening) {
      await this.applyAccessChanged(scope);
    }
  }

  async handleMachineGroupInvalidation(
    db: Database,
    scope: { actorId?: string; serverId?: string },
  ): Promise<void> {
    if (!this.db) this.db = db;
    await this.applyAccessChanged({ userId: scope.actorId, serverId: scope.serverId });
  }

  private async applyAccessChanged(scope: { userId?: string; serverId?: string }): Promise<void> {
    const invalidationTs = Date.now();
    if (scope.serverId) {
      WsBridge.broadcastToServerDaemons(
        new Set([scope.serverId]),
        CLOUD_SKILL_DOCS_WS.INVALIDATED,
        { ts: invalidationTs },
      );
    } else if (scope.userId) {
      await this.broadcastCloudSkillDocsInvalidated([scope.userId], invalidationTs, this.db ?? undefined).catch(() => {});
    } else if (typeof WsBridge.getAll === 'function') {
      const serverIds = new Set<string>();
      for (const [sid, bridge] of WsBridge.getAll()) {
        if (typeof bridge.isDaemonConnected === 'function' && !bridge.isDaemonConnected()) continue;
        serverIds.add(sid);
      }
      if (serverIds.size > 0) {
        WsBridge.broadcastToServerDaemons(serverIds, CLOUD_SKILL_DOCS_WS.INVALIDATED, { ts: invalidationTs });
      }
    }
    if (this.clients.size === 0) {
      this.bumpInvalidationScope(scope);
      return;
    }
    const targets = [...this.clients.values()].filter((sub) => {
      if (scope.userId && sub.userId !== scope.userId) return false;
      return true;
    });
    if (targets.length === 0) {
      this.bumpInvalidationScope(scope);
      return;
    }
    await this.syncSubscriptionsBatch(targets, true, true, true);
  }

  async refreshLiveSubscriptions(dbOverride?: Database): Promise<void> {
    if (this.clients.size === 0) {
      this.bumpInvalidationScope();
      return;
    }
    if (dbOverride && !this.db) this.db = dbOverride;
    const subs = [...this.clients.values()];
    if (dbOverride) {
      for (const sub of subs) sub.db = dbOverride;
    }
    await this.syncSubscriptionsBatch(subs, true, true, true);
  }

  private async resolveFreshUserAclForBatch(
    db: Database,
    userId: string,
    authoritativeInvalidation: boolean,
  ): Promise<ResolvedLiveUserAcl> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resolved = await this.resolveLiveUserAcl(db, userId);
      if (resolved.earliestExpiresAt !== null && Date.now() >= resolved.earliestExpiresAt) {
        if (this.getUserEpochKey(userId) === resolved.epochKey) {
          this.bumpInvalidationScope({ userId });
        }
        continue;
      }
      if (!authoritativeInvalidation && this.getUserEpochKey(userId) !== resolved.epochKey) {
        continue;
      }
      return resolved;
    }
    return this.resolveLiveUserAcl(db, userId);
  }

  private async syncSubscriptionsBatch(
    subs: ClientSubscription[],
    pushSnapshotOnLoss: boolean,
    pushSnapshotOnGain: boolean,
    authoritativeInvalidation = true,
  ): Promise<Map<ClientSubscription, Omit<VerifiedRecipientAccess, 'entry'>>> {
    const verified = new Map<ClientSubscription, Omit<VerifiedRecipientAccess, 'entry'>>();
    if (authoritativeInvalidation) {
      const touchedUsers = new Set<string>();
      for (const sub of subs) {
        if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) continue;
        if (!touchedUsers.has(sub.userId)) {
          touchedUsers.add(sub.userId);
          this.bumpInvalidationScope({ userId: sub.userId });
        }
      }
    }

    const activeSubs = subs.filter((sub) => sub.ws.readyState === WebSocket.OPEN && this.clients.has(sub.ws));
    if (activeSubs.length === 0) return verified;

    const startEpochBySub = new Map<ClientSubscription, number>();
    type SettledAclResult =
      | { ok: true; value: ResolvedLiveUserAcl }
      | { ok: false; err: unknown };
    const aclPromiseByUser = new Map<string, Promise<SettledAclResult>>();
    for (const sub of activeSubs) {
      startEpochBySub.set(sub, sub.invalidationEpoch);
      if (!aclPromiseByUser.has(sub.userId)) {
        const userId = sub.userId;
        aclPromiseByUser.set(
          userId,
          this.resolveFreshUserAclForBatch(sub.db, userId, authoritativeInvalidation).then(
            (value): SettledAclResult => ({ ok: true, value }),
            (err): SettledAclResult => {
              logger.warn({ err, userId }, 'Failed to resolve live user ACL during global task sync');
              return { ok: false, err };
            },
          ),
        );
      }
    }

    for (const sub of activeSubs) {
      const startEpoch = startEpochBySub.get(sub)!;
      if (!this.clients.has(sub.ws) || sub.ws.readyState !== WebSocket.OPEN || sub.invalidationEpoch !== startEpoch) {
        continue;
      }

      const aclOutcome = await aclPromiseByUser.get(sub.userId)!;
      if (!aclOutcome.ok) {
        continue;
      }
      let resolved = aclOutcome.value;
      if (!this.clients.has(sub.ws) || sub.ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (this.getUserEpochKey(sub.userId) !== resolved.epochKey || sub.invalidationEpoch !== startEpoch) {
        if (authoritativeInvalidation) continue;
        try {
          resolved = await this.resolveFreshUserAclForBatch(sub.db, sub.userId, false);
        } catch (err) {
          logger.warn({ err, userId: sub.userId }, 'Failed to re-resolve live user ACL during global task sync');
          continue;
        }
        if (
          !this.clients.has(sub.ws)
          || sub.ws.readyState !== WebSocket.OPEN
          || this.getUserEpochKey(sub.userId) !== resolved.epochKey
        ) {
          continue;
        }
      }

      if (!resolved.allowed) {
        this.clearClientExpiryTimer(sub);
        this.clients.delete(sub.ws);
        try { sub.ws.close(1008, 'account_inactive'); } catch { /* ignore */ }
        continue;
      }

      if (resolved.earliestExpiresAt !== null && Date.now() >= resolved.earliestExpiresAt) {
        void this.syncSubscriptionsBatch([sub], true, true, true).catch(() => {});
        continue;
      }

      let commit = this.commitSubAccessMap(sub, resolved.accessMap, resolved.aclSeq, resolved.earliestExpiresAt);
      if (!commit.accepted) {
        try {
          resolved = await this.resolveFreshUserAclForBatch(sub.db, sub.userId, authoritativeInvalidation);
        } catch (err) {
          logger.warn({ err, userId: sub.userId }, 'Failed to refresh stale live user ACL during global task sync');
          continue;
        }
        if (
          !this.clients.has(sub.ws)
          || sub.ws.readyState !== WebSocket.OPEN
          || !resolved.allowed
          || (resolved.earliestExpiresAt !== null && Date.now() >= resolved.earliestExpiresAt)
          || this.getUserEpochKey(sub.userId) !== resolved.epochKey
        ) {
          continue;
        }
        commit = this.commitSubAccessMap(sub, resolved.accessMap, resolved.aclSeq, resolved.earliestExpiresAt);
        if (!commit.accepted) continue;
      }

      const { diffFromPublished, diffFromCurrent } = commit;

      const targetAclGen = sub.effectiveAclGeneration;
      const targetInvalidationEpoch = sub.invalidationEpoch;
      const targetEpochKey = this.getUserEpochKey(sub.userId);
      const filterDirty = sub.publishedFilterRevision !== sub.filterRevision;
      const needsSnapshot = !sub.initialSnapshotSent
        || filterDirty
        || (diffFromPublished.lost && pushSnapshotOnLoss)
        || (diffFromPublished.gained && pushSnapshotOnGain)
        || (diffFromCurrent.lost && pushSnapshotOnLoss);
      const alreadyLoadingMatchingSnapshot =
        sub.inFlightSnapshot !== null
        && sub.inFlightSnapshot.invalidationEpoch === targetInvalidationEpoch
        && sub.inFlightSnapshot.effectiveAclGeneration === targetAclGen
        && sub.inFlightSnapshot.filterRevision === sub.filterRevision;

      if (needsSnapshot && !alreadyLoadingMatchingSnapshot) {
        await this.sendSnapshotToClient(sub, {
          expectedEffectiveAclGeneration: targetAclGen,
          expectedInvalidationEpoch: targetInvalidationEpoch,
        });
      }

      if (
        !this.clients.has(sub.ws)
        || sub.ws.readyState !== WebSocket.OPEN
        || sub.effectiveAclGeneration !== targetAclGen
        || sub.invalidationEpoch !== targetInvalidationEpoch
        || this.getUserEpochKey(sub.userId) !== targetEpochKey
      ) {
        continue;
      }

      verified.set(sub, {
        sub,
        epochKey: targetEpochKey,
        invalidationEpoch: targetInvalidationEpoch,
        effectiveAclGeneration: targetAclGen,
        earliestExpiresAt: resolved.earliestExpiresAt,
      });
    }
    return verified;
  }

  private enqueueTaskBroadcast(serverId: string, taskId: string, fn: () => Promise<void>): Promise<void> {
    const key = `${serverId}\u0000${taskId}`;
    const prev = this.taskNotifyQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(fn);
    const cleanup = next
      .catch(() => undefined)
      .finally(() => {
        if (this.taskNotifyQueues.get(key) === cleanup) {
          this.taskNotifyQueues.delete(key);
        }
      });
    this.taskNotifyQueues.set(key, cleanup);
    return next;
  }

  async notifyTaskUpdated(
    db: Database | null,
    serverId: string,
    taskId: string,
    fallbackRow?: GlobalTaskSummaryRow,
  ): Promise<void> {
    const activeDb = db ?? this.db ?? null;
    const envelope: GlobalTaskNotifyEnvelope = {
      kind: 'task',
      serverId,
      taskId,
      ts: Date.now(),
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope));

    if (!this.pgListening) {
      await this.enqueueTaskBroadcast(serverId, taskId, async () => {
        const row = activeDb
          ? (await getGlobalTaskSummaryForServerTask(activeDb, serverId, taskId)) ?? fallbackRow ?? null
          : (fallbackRow ?? null);
        if (row) await this.broadcastTaskUpsert(row);
      });
    }
  }

  async notifyBrainText(
    db: Database | null,
    input: Omit<GlobalTaskBrainTextEvent, 'serverName'> & { serverName?: string },
  ): Promise<void> {
    const activeDb = db ?? this.db ?? null;
    const truncated = truncateGlobalBrainText(input.text, GLOBAL_TASK_BRAIN_TEXT_MAX_CHARS);
    if (!truncated) return;

    let serverName = input.serverName?.trim() || '';
    if (!serverName && activeDb) {
      const meta = await getServerMetaForGlobalTask(activeDb, input.serverId);
      if (!meta) return;
      serverName = meta.name;
    }
    if (!serverName) serverName = input.serverId;

    const notifyObj: Record<string, unknown> = {
      kind: 'brain_text',
      serverId: input.serverId,
      serverName,
      sessionName: input.sessionName,
      ...(input.projectName ? { projectName: input.projectName } : {}),
      eventId: input.eventId,
      text: truncated,
      ts: input.ts,
    };
    const boundedJson = serializeBoundedPgNotifyPayload(notifyObj, 'text', GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    await emitGlobalTaskPgNotify(activeDb, boundedJson);

    if (!this.pgListening) {
      const parsed = JSON.parse(boundedJson) as Extract<GlobalTaskNotifyEnvelope, { kind: 'brain_text' }>;
      await this.broadcastBrainText({
        serverId: parsed.serverId,
        serverName: parsed.serverName,
        sessionName: parsed.sessionName,
        ...(parsed.projectName ? { projectName: parsed.projectName } : {}),
        eventId: parsed.eventId,
        text: parsed.text,
        ts: parsed.ts,
      });
    }
  }

  async notifyBrainState(db: Database | null, input: GlobalTaskBrainStateEvent): Promise<void> {
    const serverId = typeof input.serverId === 'string' ? input.serverId.trim() : '';
    const sessionName = typeof input.sessionName === 'string' ? input.sessionName.trim() : '';
    const state = typeof input.state === 'string' ? input.state.trim() : '';
    if (!serverId || !sessionName || !state) return;
    const activeDb = db ?? this.db ?? null;
    const ts = Number(input.ts ?? Date.now()) || Date.now();
    const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'brain_state' }> = {
      kind: 'brain_state',
      serverId,
      sessionName,
      state,
      ts,
    };
    const json = JSON.stringify(envelope);
    if (utf8Encoder.encode(json).length <= GLOBAL_TASK_PG_NOTIFY_MAX_BYTES) {
      await emitGlobalTaskPgNotify(activeDb, json);
    }

    if (!this.pgListening) {
      await this.broadcastBrainState({ serverId, sessionName, state, ts });
    }
  }

  async notifyServerState(db: Database | null, serverId: string, online: boolean): Promise<void> {
    const activeDb = db ?? this.db ?? null;
    const envelope: GlobalTaskNotifyEnvelope = {
      kind: 'server_state',
      serverId,
      online,
      ts: Date.now(),
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope));

    if (!this.pgListening) {
      await this.broadcastServerState(serverId, online);
    }
  }

  async notifyAskAnswerResolved(
    db: Database | null,
    input: {
      serverId: string;
      ownerUserId?: string;
      isPrivate: boolean;
      item: AskAnswerResolvedItem;
    },
  ): Promise<void> {
    const serverId = typeof input.serverId === 'string' ? input.serverId.trim() : '';
    const sessionName = typeof input.item?.sessionName === 'string' ? input.item.sessionName.trim() : '';
    const toolUseId = typeof input.item?.toolUseId === 'string' && input.item.toolUseId.trim()
      ? input.item.toolUseId.trim()
      : undefined;
    const eventId = typeof input.item?.eventId === 'string' && input.item.eventId.trim()
      ? input.item.eventId.trim()
      : undefined;
    const encodedEventId = encodeAskQuestionEventIdFields(eventId);
    const inputQuestionEventIdHash = typeof input.item?.questionEventIdHash === 'string' && input.item.questionEventIdHash.trim()
      ? input.item.questionEventIdHash.trim()
      : undefined;
    const questionEventIdHash = inputQuestionEventIdHash ?? encodedEventId.questionEventIdHash;
    if (!serverId || !sessionName || !resolveAskQuestionKey(toolUseId, eventId ?? questionEventIdHash)) return;

    const ownerUserId = typeof input.ownerUserId === 'string' && input.ownerUserId.trim()
      ? input.ownerUserId.trim()
      : undefined;
    const isPrivate = Boolean(input.isPrivate);
    const disposition = input.item.disposition === 'dismissed' ? 'dismissed' : 'answered';
    const resolvedAt = typeof input.item.resolvedAt === 'number' && Number.isFinite(input.item.resolvedAt)
      ? input.item.resolvedAt
      : Date.now();
    const rawAnswer = typeof input.item.answer === 'string' && input.item.answer.length > 0
      ? input.item.answer
      : undefined;

    const baseItem: AskAnswerResolvedItem = {
      sessionName,
      ...(toolUseId ? { toolUseId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(questionEventIdHash ? { questionEventIdHash } : {}),
      disposition,
      resolvedAt,
    };
    const fullItem: AskAnswerResolvedItem = {
      ...baseItem,
      ...(rawAnswer !== undefined ? { answer: rawAnswer } : {}),
    };
    const baseEnvelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'ask_answer_resolved' }> = {
      kind: 'ask_answer_resolved',
      serverId,
      ...(ownerUserId ? { ownerUserId } : {}),
      isPrivate,
      item: baseItem,
    };

    let notifyEnvelope = {
      ...baseEnvelope,
      item: fullItem,
    };
    let notifyJson = JSON.stringify(notifyEnvelope);
    if (utf8Encoder.encode(notifyJson).length > GLOBAL_TASK_PG_NOTIFY_MAX_BYTES) {
      // Never emit a truncated answer over PG NOTIFY (it could overwrite a full same-server answer).
      // Omit `answer` entirely while keeping all locating metadata intact.
      notifyEnvelope = baseEnvelope;
      notifyJson = JSON.stringify(baseEnvelope);
    }
    if (
      utf8Encoder.encode(notifyJson).length > GLOBAL_TASK_PG_NOTIFY_MAX_BYTES
      && baseItem.eventId
      && questionEventIdHash
    ) {
      // When the raw eventId itself overflows PG NOTIFY even without `answer`, drop inline `eventId`
      // and keep the bounded 37-byte `questionEventIdHash` so cross-pod cleanup still fires.
      const { eventId: _oversizedEventId, ...compactBaseItem } = baseItem;
      notifyEnvelope = {
        ...baseEnvelope,
        item: { ...compactBaseItem, questionEventIdHash },
      };
      notifyJson = JSON.stringify(notifyEnvelope);
    }

    const activeDb = db ?? this.db ?? null;
    if (utf8Encoder.encode(notifyJson).length <= GLOBAL_TASK_PG_NOTIFY_MAX_BYTES) {
      await emitGlobalTaskPgNotify(activeDb, notifyJson);
    }

    if (!this.pgListening) {
      await this.broadcastAskAnswerResolved(notifyEnvelope);
    }
  }

  async notifyPushNotification(
    db: Database | null,
    input: {
      userId: string;
      eventId: string;
      questionEventId?: string;
      questionEventIdHash?: string;
      title: string;
      body: string;
      notificationType?: PushNotificationType;
      serverId?: string;
      session?: string;
      toolUseId?: string;
      taskId?: string;
      eventType?: string;
      ts?: number;
    },
  ): Promise<void> {
    if (!input.userId || !input.eventId || !input.title) return;
    const activeDb = db ?? this.db ?? null;
    const boundedTitle = truncateGlobalBrainText(input.title, MAX_NOTIFICATION_TITLE_CHARS) || 'Notification';
    const boundedEventId = boundNotificationEventId(input.eventId);
    const trimmedToolUseId = typeof input.toolUseId === 'string' ? input.toolUseId.trim() : '';
    const exactToolUseId = trimmedToolUseId && trimmedToolUseId.length <= ASK_QUESTION_PUSH_TOOL_USE_ID_MAX_CHARS
      ? trimmedToolUseId
      : undefined;
    const encodedQuestionEventId = encodeAskQuestionEventIdFields(input.questionEventId);
    const exactQuestionEventId = encodedQuestionEventId.questionEventId;
    const trimmedHash = typeof input.questionEventIdHash === 'string' ? input.questionEventIdHash.trim() : '';
    const exactQuestionEventIdHash = exactQuestionEventId
      ? undefined
      : (trimmedHash && trimmedHash.length <= 64
        ? trimmedHash
        : encodedQuestionEventId.questionEventIdHash);
    const notifyObj: Extract<GlobalTaskNotifyEnvelope, { kind: 'notification' }> = {
      kind: 'notification' as const,
      userId: input.userId,
      eventId: boundedEventId,
      ...(exactQuestionEventId ? { questionEventId: exactQuestionEventId } : {}),
      ...(exactQuestionEventIdHash ? { questionEventIdHash: exactQuestionEventIdHash } : {}),
      title: boundedTitle,
      body: input.body ?? '',
      ...(input.notificationType ? { notificationType: input.notificationType } : {}),
      ...(input.serverId ? { serverId: truncateGlobalBrainText(input.serverId, MAX_NOTIFICATION_DATA_FIELD_CHARS) } : {}),
      ...(input.session ? { session: truncateGlobalBrainText(input.session, MAX_NOTIFICATION_DATA_FIELD_CHARS) } : {}),
      ...(exactToolUseId ? { toolUseId: exactToolUseId } : {}),
      ...(input.taskId ? { taskId: truncateGlobalBrainText(input.taskId, MAX_NOTIFICATION_DATA_FIELD_CHARS) } : {}),
      ...(input.eventType ? { eventType: truncateGlobalBrainText(input.eventType, MAX_NOTIFICATION_DATA_FIELD_CHARS) } : {}),
      ts: Number(input.ts ?? Date.now()) || Date.now(),
    };
    let boundedJson = serializeBoundedPushEnvelope(notifyObj, GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    if (utf8Encoder.encode(boundedJson).length > GLOBAL_TASK_PG_NOTIFY_MAX_BYTES && notifyObj.questionEventId) {
      // Never drop identity silently when inline questionEventId overflows: fall back to 37-byte hash.
      const { questionEventId: droppedQuestionEventId, ...withoutQuestionEventId } = notifyObj;
      const fallbackHash = encodeAskQuestionEventIdFields(droppedQuestionEventId).questionEventIdHash
        ?? `qevt_${createHash('sha256').update(droppedQuestionEventId, 'utf8').digest('hex').slice(0, 32)}`;
      boundedJson = serializeBoundedPushEnvelope(
        { ...withoutQuestionEventId, questionEventIdHash: fallbackHash },
        GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
      );
    }
    if (utf8Encoder.encode(boundedJson).length > GLOBAL_TASK_PG_NOTIFY_MAX_BYTES && notifyObj.toolUseId) {
      const { questionEventId: _droppedQ, toolUseId: _droppedT, ...withoutIds } = notifyObj;
      boundedJson = serializeBoundedPushEnvelope(withoutIds, GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    }
    await emitGlobalTaskPgNotify(activeDb, boundedJson);

    if (!this.pgListening) {
      const parsed = JSON.parse(boundedJson) as Extract<GlobalTaskNotifyEnvelope, { kind: 'notification' }>;
      await this.broadcastUserNotification(parsed.userId, {
        eventId: parsed.eventId,
        ...(parsed.questionEventId ? { questionEventId: parsed.questionEventId } : {}),
        ...(parsed.questionEventIdHash ? { questionEventIdHash: parsed.questionEventIdHash } : {}),
        title: parsed.title,
        body: parsed.body,
        ...(parsed.notificationType ? { notificationType: parsed.notificationType } : {}),
        ...(parsed.serverId ? { serverId: parsed.serverId } : {}),
        ...(parsed.session ? { session: parsed.session } : {}),
        ...(parsed.toolUseId ? { toolUseId: parsed.toolUseId } : {}),
        ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
        ...(parsed.eventType ? { eventType: parsed.eventType } : {}),
        ts: parsed.ts,
      });
    }
  }

  hasPushStreamTargetForDevice(userId: string, deviceId: string): boolean {
    if (!userId || !deviceId) return false;
    // When PG pubsub is active another pod may hold the matching device SSE stream;
    // every pod's PushStreamHub.publish filters strictly by sub.deviceId.
    if (this.pgListening) return true;
    return this.pushStreamTarget.hasSubscribers(userId, deviceId);
  }

  async notifyPushStream(
    db: Database | null,
    input: {
      userId: string;
      eventId: string;
      title: string;
      body: string;
      notificationType?: PushNotificationType;
      badge?: number;
      data?: Record<string, string>;
      ts?: number;
    },
  ): Promise<void> {
    if (!input.userId || !input.eventId || !input.title) return;
    const activeDb = db ?? this.db ?? null;
    const boundedTitle = truncateGlobalBrainText(input.title, MAX_NOTIFICATION_TITLE_CHARS) || 'Notification';
    const boundedEventId = boundNotificationEventId(input.eventId);
    const boundedData = sanitizePushStreamData(input.data);
    const notifyObj = {
      kind: 'push_stream' as const,
      userId: input.userId,
      eventId: boundedEventId,
      title: boundedTitle,
      body: input.body ?? '',
      ...(input.notificationType ? { notificationType: input.notificationType } : {}),
      ...(input.badge != null ? { badge: input.badge } : {}),
      ...(boundedData ? { data: boundedData } : {}),
      ts: Number(input.ts ?? Date.now()) || Date.now(),
    };
    const boundedJson = serializeBoundedPushEnvelope(notifyObj, GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    await emitGlobalTaskPgNotify(activeDb, boundedJson);

    if (!this.pgListening) {
      const parsed = JSON.parse(boundedJson) as Extract<GlobalTaskNotifyEnvelope, { kind: 'push_stream' }>;
      this.pushStreamTarget.publish(parsed.userId, {
        id: parsed.eventId,
        title: parsed.title,
        body: parsed.body,
        ...(parsed.notificationType ? { type: parsed.notificationType } : {}),
        ...(parsed.badge != null ? { badge: parsed.badge } : {}),
        ...(parsed.data ? { data: parsed.data } : {}),
      });
    }
  }

  async notifyPushCredentialRevoked(
    db: Database | null,
    input: {
      userId: string;
      keyId?: string;
      allApiKeys?: boolean;
    },
  ): Promise<void> {
    if (!input.userId) return;
    const activeDb = db ?? this.db ?? null;
    const envelope: GlobalTaskNotifyEnvelope = {
      kind: 'push_credential_revoked',
      userId: input.userId,
      ...(input.keyId ? { keyId: input.keyId } : {}),
      ...(input.allApiKeys ? { allApiKeys: true } : {}),
      ts: Date.now(),
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope));

    if (!this.pgListening) {
      this.applyPushCredentialRevoked(envelope);
    }
  }

  private applyPushCredentialRevoked(
    input: {
      userId: string;
      keyId?: string;
      allApiKeys?: boolean;
    },
  ): void {
    if (input.keyId) {
      this.pushStreamTarget.closeByApiKey(input.userId, input.keyId);
    }
    if (input.allApiKeys) {
      this.pushStreamTarget.closeByAllUserApiKeys(input.userId);
    }
  }

  async handleNotifyPayload(rawPayload: string, dbOverride?: Database): Promise<void> {
    let parsed: GlobalTaskNotifyEnvelope;
    try {
      parsed = JSON.parse(rawPayload) as GlobalTaskNotifyEnvelope;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    if (parsed.kind === 'task') {
      if (!parsed.serverId || !parsed.taskId) return;
      await this.enqueueTaskBroadcast(parsed.serverId, parsed.taskId, async () => {
        const activeDb = dbOverride ?? this.db ?? this.clients.values().next().value?.db;
        if (!activeDb) return;
        const row = await getGlobalTaskSummaryForServerTask(activeDb, parsed.serverId, parsed.taskId);
        if (row) await this.broadcastTaskUpsert(row);
      });
      return;
    }

    if (parsed.kind === 'brain_text') {
      const text = truncateGlobalBrainText(parsed.text, GLOBAL_TASK_BRAIN_TEXT_MAX_CHARS);
      if (!text || !parsed.serverId || !parsed.sessionName || !parsed.eventId) return;
      await this.broadcastBrainText({
        serverId: parsed.serverId,
        serverName: parsed.serverName || parsed.serverId,
        sessionName: parsed.sessionName,
        ...(parsed.projectName ? { projectName: parsed.projectName } : {}),
        eventId: parsed.eventId,
        text,
        ts: Number(parsed.ts ?? Date.now()) || Date.now(),
      });
      return;
    }

    if (parsed.kind === 'brain_state' && parsed.serverId && parsed.sessionName && parsed.state) {
      await this.broadcastBrainState({
        serverId: parsed.serverId,
        sessionName: parsed.sessionName,
        state: parsed.state,
        ts: Number(parsed.ts ?? Date.now()) || Date.now(),
      });
      return;
    }

    if (parsed.kind === 'server_state' && parsed.serverId) {
      await this.broadcastServerState(parsed.serverId, Boolean(parsed.online));
      return;
    }

    if (parsed.kind === 'ask_answer_resolved' && parsed.serverId && parsed.item) {
      const sessionName = typeof parsed.item.sessionName === 'string' ? parsed.item.sessionName.trim() : '';
      const toolUseId = typeof parsed.item.toolUseId === 'string' && parsed.item.toolUseId.trim()
        ? parsed.item.toolUseId.trim()
        : undefined;
      const eventId = typeof parsed.item.eventId === 'string' && parsed.item.eventId.trim()
        ? parsed.item.eventId.trim()
        : undefined;
      const encodedEventId = encodeAskQuestionEventIdFields(eventId);
      const questionEventIdHash = typeof parsed.item.questionEventIdHash === 'string' && parsed.item.questionEventIdHash.trim()
        ? parsed.item.questionEventIdHash.trim()
        : encodedEventId.questionEventIdHash;
      if (!sessionName || !resolveAskQuestionKey(toolUseId, eventId ?? questionEventIdHash)) return;
      await this.broadcastAskAnswerResolved({
        kind: 'ask_answer_resolved',
        serverId: parsed.serverId,
        ...(typeof parsed.ownerUserId === 'string' && parsed.ownerUserId.trim()
          ? { ownerUserId: parsed.ownerUserId.trim() }
          : {}),
        isPrivate: Boolean(parsed.isPrivate),
        item: {
          sessionName,
          ...(toolUseId ? { toolUseId } : {}),
          ...(eventId ? { eventId } : {}),
          ...(questionEventIdHash ? { questionEventIdHash } : {}),
          ...(typeof parsed.item.answer === 'string' && parsed.item.answer.length > 0
            ? { answer: parsed.item.answer }
            : {}),
          disposition: parsed.item.disposition === 'dismissed' ? 'dismissed' : 'answered',
          resolvedAt: typeof parsed.item.resolvedAt === 'number' && Number.isFinite(parsed.item.resolvedAt)
            ? parsed.item.resolvedAt
            : Date.now(),
        },
      });
      return;
    }

    if (parsed.kind === 'notification') {
      if (!parsed.userId || !parsed.eventId || !parsed.title) return;
      await this.broadcastUserNotification(parsed.userId, {
        eventId: parsed.eventId,
        ...(parsed.questionEventId ? { questionEventId: parsed.questionEventId } : {}),
        ...(parsed.questionEventIdHash ? { questionEventIdHash: parsed.questionEventIdHash } : {}),
        title: parsed.title,
        body: typeof parsed.body === 'string' ? parsed.body : '',
        ...(parsed.notificationType ? { notificationType: parsed.notificationType } : {}),
        ...(parsed.serverId ? { serverId: parsed.serverId } : {}),
        ...(parsed.session ? { session: parsed.session } : {}),
        ...(parsed.toolUseId ? { toolUseId: parsed.toolUseId } : {}),
        ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
        ...(parsed.eventType ? { eventType: parsed.eventType } : {}),
        ts: Number(parsed.ts ?? Date.now()) || Date.now(),
      });
      return;
    }

    if (parsed.kind === 'push_stream') {
      if (!parsed.userId || !parsed.eventId || !parsed.title) return;
      this.pushStreamTarget.publish(parsed.userId, {
        id: parsed.eventId,
        title: parsed.title,
        body: typeof parsed.body === 'string' ? parsed.body : '',
        ...(parsed.notificationType ? { type: parsed.notificationType } : {}),
        ...(typeof parsed.badge === 'number' ? { badge: parsed.badge } : {}),
        ...(parsed.data ? { data: parsed.data } : {}),
      });
      return;
    }

    if (parsed.kind === 'push_credential_revoked') {
      if (!parsed.userId) return;
      this.applyPushCredentialRevoked(parsed);
      return;
    }

    if (parsed.kind === 'access_changed') {
      await this.applyAccessChanged({ userId: parsed.userId, serverId: parsed.serverId });
      return;
    }

    if (parsed.kind === 'cloud_doc_updated' && parsed.docId) {
      await this.broadcastCloudDocUpdated(parsed, dbOverride);
      return;
    }

    if (parsed.kind === 'cloud_doc_access_changed' && Array.isArray(parsed.docIds)) {
      this.bumpCloudDocAclEpoch(parsed.docIds);
      await this.revalidateCloudDocSubscribers(dbOverride, parsed.docIds);
      return;
    }

    if (parsed.kind === 'cloud_skill_docs_invalidated' && Array.isArray(parsed.userIds)) {
      await this.broadcastCloudSkillDocsInvalidated(parsed.userIds, parsed.ts, dbOverride);
      return;
    }

    if (parsed.kind === 'cloud_doc_live_op_dispatch' && parsed.opId) {
      await this.handleLiveOpDispatchEnvelope(parsed, dbOverride);
      return;
    }

    if (parsed.kind === 'cloud_doc_live_op_event' && parsed.opId) {
      this.resolveLiveOpWaiters(parsed.opId, parsed.status);
      return;
    }

    if (parsed.kind === 'server_doc_updated' && parsed.serverId && parsed.path) {
      await this.broadcastServerDocUpdated(parsed, dbOverride);
      return;
    }

    if (parsed.kind === 'quick_data_updated' && parsed.userId) {
      this.broadcastQuickDataUpdatedLocal(parsed.userId, parsed.version);
      return;
    }

    if (parsed.kind === 'recent_topics_updated' && parsed.userId) {
      this.broadcastRecentTopicsUpdatedLocal(parsed.userId, parsed);
      return;
    }

    if (parsed.kind === 'live_activity_prefs_changed' && parsed.userId) {
      this.handleLiveActivityPreferencesChangedLocal(parsed.userId, dbOverride);
    }
  }

  private handleLiveActivityPreferencesChangedLocal(
    userId: string,
    dbOverride?: Database,
    envOverride?: Env,
  ): void {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) return;
    const activeDb = dbOverride ?? this.liveActivityConfig?.db ?? this.liveOpConfig?.db ?? this.db;
    const activeEnv = envOverride ?? this.liveActivityConfig?.env ?? this.liveOpConfig?.env;
    if (!activeDb || !activeEnv) return;
    scheduleLiveActivityStateUpdate(activeDb, activeEnv, cleanUserId, { reason: 'preferences' });
  }

  async notifyLiveActivityPreferencesChanged(
    db: Database | null,
    userId: string,
    envOverride?: Env,
  ): Promise<void> {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) return;
    const activeDb = db ?? this.liveActivityConfig?.db ?? this.liveOpConfig?.db ?? this.db ?? null;
    if (!this.pgListening) {
      this.handleLiveActivityPreferencesChangedLocal(cleanUserId, activeDb ?? undefined, envOverride);
      return;
    }
    const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'live_activity_prefs_changed' }> = {
      kind: 'live_activity_prefs_changed',
      userId: cleanUserId,
      ts: Date.now(),
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope)).catch(() => {});
  }

  async notifyCloudDocAccessChanged(db: Database | null, docIds: readonly string[]): Promise<void> {
    const uniqueDocIds = [...new Set(docIds.map((d) => d.trim()).filter(Boolean))];
    if (uniqueDocIds.length === 0) return;
    this.bumpCloudDocAclEpoch(uniqueDocIds);
    const activeDb = db ?? this.db ?? null;
    const chunks = this.serializeCloudDocAccessChangedChunks(uniqueDocIds, Date.now());
    await Promise.all(
      chunks.map((payload) => emitGlobalTaskPgNotify(activeDb, payload).catch(() => {})),
    );
    await this.revalidateCloudDocSubscribers(activeDb ?? undefined, uniqueDocIds);
  }

  async notifyCloudDocUpdated(
    db: Database | null,
    event: Omit<CloudDocUpdatedEvent, 'ts'> & { ts?: number },
  ): Promise<void> {
    const activeDb = db ?? this.db ?? null;
    const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_doc_updated' }> = {
      kind: 'cloud_doc_updated',
      docId: event.docId,
      docVersion: event.docVersion,
      saveSeq: event.saveSeq,
      contentSha256: event.contentSha256,
      ...(event.originEditorSessionKey ? { originEditorSessionKey: event.originEditorSessionKey } : {}),
      ts: event.ts ?? Date.now(),
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope)).catch(() => {});
    if (!this.pgListening) {
      await this.broadcastCloudDocUpdated(envelope, activeDb ?? undefined);
    }
  }

  private broadcastQuickDataUpdatedLocal(userId: string, version?: string): void {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) return;
    const payload = version
      ? { type: GLOBAL_TASK_MODE_MSG.QUICK_DATA_UPDATED, version }
      : { type: GLOBAL_TASK_MODE_MSG.QUICK_DATA_UPDATED };
    if (typeof WsBridge.broadcastToUserBrowsers === 'function') {
      WsBridge.broadcastToUserBrowsers(cleanUserId, { ...payload });
    }
    const frame: GlobalTaskServerFrame = version
      ? { type: GLOBAL_TASK_MODE_MSG.QUICK_DATA_UPDATED, version }
      : { type: GLOBAL_TASK_MODE_MSG.QUICK_DATA_UPDATED };
    for (const sub of this.clients.values()) {
      if (sub.userId !== cleanUserId || sub.ws.readyState !== WebSocket.OPEN) continue;
      safeSendWs(sub.ws, frame);
    }
  }

  async notifyQuickDataUpdated(
    db: Database | null,
    userId: string,
    version?: string,
  ): Promise<void> {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) return;
    const activeDb = db ?? this.db ?? null;
    const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'quick_data_updated' }> = {
      kind: 'quick_data_updated',
      userId: cleanUserId,
      ...(version ? { version } : {}),
      ts: Date.now(),
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope)).catch(() => {});
    if (!this.pgListening) {
      this.broadcastQuickDataUpdatedLocal(cleanUserId, version);
    }
  }

  private broadcastRecentTopicsUpdatedLocal(
    userId: string,
    event: {
      action: RecentTopicsUpdatedAction;
      topicId?: string;
      serverId?: string | null;
      sessionName?: string | null;
      ts: number;
    },
  ): void {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) return;
    const payload: RecentTopicsUpdatedWsMessage = {
      type: GLOBAL_TASK_MODE_MSG.RECENT_TOPICS_UPDATED,
      action: event.action,
      ...(event.topicId ? { topicId: event.topicId } : {}),
      ...(event.serverId !== undefined ? { serverId: event.serverId } : {}),
      ...(event.sessionName !== undefined ? { sessionName: event.sessionName } : {}),
      ts: event.ts,
    };
    if (typeof WsBridge.broadcastToUserBrowsers === 'function') {
      WsBridge.broadcastToUserBrowsers(cleanUserId, { ...payload });
    }
    for (const sub of this.clients.values()) {
      if (sub.userId !== cleanUserId || sub.ws.readyState !== WebSocket.OPEN) continue;
      safeSendWs(sub.ws, payload);
    }
  }

  async notifyRecentTopicsUpdated(
    db: Database | null,
    userId: string,
    event: {
      action: RecentTopicsUpdatedAction;
      topicId?: string;
      serverId?: string | null;
      sessionName?: string | null;
      ts?: number;
    },
  ): Promise<void> {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) return;
    const ts = event.ts ?? Date.now();
    const activeDb = db ?? this.db ?? null;
    const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'recent_topics_updated' }> = {
      kind: 'recent_topics_updated',
      userId: cleanUserId,
      action: event.action,
      ...(event.topicId ? { topicId: event.topicId } : {}),
      ...(event.serverId !== undefined ? { serverId: event.serverId } : {}),
      ...(event.sessionName !== undefined ? { sessionName: event.sessionName } : {}),
      ts,
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope)).catch(() => {});
    if (!this.pgListening) {
      this.broadcastRecentTopicsUpdatedLocal(cleanUserId, { ...event, ts });
    }
  }

  /**
   * Notify all connected FULL daemons owned by (or shared with) `userIds` that
   * Cloud Skill Docs metadata changed so open sessions bump their skill-index cache epoch.
   */
  async notifyCloudSkillDocsInvalidated(
    db: Database | null,
    userIds: readonly string[],
  ): Promise<void> {
    const uniqueUserIds = [...new Set(userIds.map((u) => u.trim()).filter(Boolean))];
    if (uniqueUserIds.length === 0) return;
    const activeDb = db ?? this.db ?? null;
    const ts = Date.now();
    // Chunk userIds so cross-pod PG NOTIFY payloads stay well under the 8 KiB channel limit.
    for (let i = 0; i < uniqueUserIds.length; i += 100) {
      const chunk = uniqueUserIds.slice(i, i + 100);
      const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_skill_docs_invalidated' }> = {
        kind: 'cloud_skill_docs_invalidated',
        userIds: chunk,
        ts,
      };
      await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope)).catch(() => {});
      if (!this.pgListening) {
        await this.broadcastCloudSkillDocsInvalidated(chunk, ts, activeDb ?? undefined);
      }
    }
  }

  private async broadcastCloudSkillDocsInvalidated(
    userIds: readonly string[],
    ts: number,
    dbOverride?: Database,
  ): Promise<void> {
    const cleanUsers = [...new Set(userIds.map((u) => u.trim()).filter(Boolean))];
    if (cleanUsers.length === 0) return;
    const userSet = new Set(cleanUsers);
    const payload = { ts };
    await Promise.all(
      cleanUsers.map((uid) =>
        WsBridge.broadcastToUserDaemons(uid, CLOUD_SKILL_DOCS_WS.INVALIDATED, payload).catch(() => {}),
      ),
    );

    const activeDb = dbOverride ?? this.db;
    if (!activeDb || typeof WsBridge.getAll !== 'function') return;
    const extraServerIds: string[] = [];
    for (const [serverId, bridge] of WsBridge.getAll()) {
      if (typeof bridge.isDaemonConnected === 'function' && !bridge.isDaemonConnected()) continue;
      const ownerId = (bridge as unknown as { daemonOwnerUserId?: string | null }).daemonOwnerUserId;
      if (ownerId && userSet.has(ownerId)) continue;
      extraServerIds.push(serverId);
    }
    if (extraServerIds.length === 0) return;

    const now = Date.now();
    const { listSharedServerIdsForUsers } = await import('../security/server-share-boundary.js');
    const targetServers = await listSharedServerIdsForUsers(activeDb, cleanUsers, extraServerIds, now);
    if (targetServers.size > 0) {
      WsBridge.broadcastToServerDaemons(targetServers, CLOUD_SKILL_DOCS_WS.INVALIDATED, payload);
    }
  }

  private resolveLiveOpWaiters(opId: string, status: string): void {
    const listeners = this.liveOpWaiters.get(opId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener(status);
      } catch {
        // Ignore listener error
      }
    }
  }

  subscribeLiveOpEvent(opId: string, listener: (status: string) => void): () => void {
    let set = this.liveOpWaiters.get(opId);
    if (!set) {
      set = new Set();
      this.liveOpWaiters.set(opId, set);
    }
    set.add(listener);
    return () => {
      const current = this.liveOpWaiters.get(opId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.liveOpWaiters.delete(opId);
    };
  }

  async notifyCloudDocLiveOpEvent(
    db: Database | null,
    event: { opId: string; docId: string; status: string },
  ): Promise<void> {
    const activeDb = db ?? this.db ?? null;
    const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_doc_live_op_event' }> = {
      kind: 'cloud_doc_live_op_event',
      opId: event.opId,
      docId: event.docId,
      status: event.status,
      ts: Date.now(),
    };
    this.resolveLiveOpWaiters(event.opId, event.status);
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope)).catch(() => {});
  }

  async dispatchCloudDocLiveOp(
    db: Database | null,
    input: {
      opId: string;
      docId: string;
      actorUserId: string;
      targetPodId: string;
      targetConnId: string;
      editorSessionKey: string;
      editorRoomId: string;
      editorGeneration: number;
      sheetName: string;
      cellRef: string;
      value: string | number;
      dispatchDeadlineAt: number;
    },
  ): Promise<void> {
    const activeDb = db ?? this.db ?? null;
    const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_doc_live_op_dispatch' }> = {
      kind: 'cloud_doc_live_op_dispatch',
      ...input,
      ts: Date.now(),
    };
    if (input.targetPodId === this.podId) {
      await this.handleLiveOpDispatchEnvelope(envelope, activeDb ?? undefined);
      return;
    }
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope)).catch(() => {});
  }

  async handleLiveOpDispatchEnvelope(
    envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'cloud_doc_live_op_dispatch' }>,
    dbOverride?: Database,
  ): Promise<void> {
    if (envelope.targetPodId !== this.podId) return;
    const sub = [...this.clients.values()].find(
      (candidate) => candidate.connId === envelope.targetConnId && candidate.ws.readyState === WebSocket.OPEN,
    );
    if (!sub) return;
    const subMeta = sub.docSubs.get(envelope.docId);
    if (
      !subMeta
      || subMeta.mode !== 'edit'
      || subMeta.editorGeneration !== envelope.editorGeneration
      || subMeta.editorSessionKey !== envelope.editorSessionKey
      || !subMeta.editorRoomId
      || subMeta.editorRoomId !== envelope.editorRoomId
    ) {
      return;
    }
    const activeDb = dbOverride ?? sub.db ?? this.db;
    if (!activeDb) return;

    const now = Date.now();
    if (now > envelope.dispatchDeadlineAt) {
      const expired = await expirePendingCloudDocLiveOpCas(activeDb, {
        opId: envelope.opId,
        now,
        resultJson: buildExpiredOpResultJson('expired_unexecuted', envelope.opId),
      });
      if (expired) {
        await this.notifyCloudDocLiveOpEvent(activeDb, {
          opId: envelope.opId,
          docId: envelope.docId,
          status: 'expired_unexecuted',
        });
      }
      return;
    }

    // Re-verify live DB ACL for BOTH socket subscriber and op actor, plus active editor room, before CAS & ws.send
    const [socketAccess, actorLive, actorAccess, activeSessions] = await Promise.all([
      this.enforceSubscriptionDocAccess(sub, envelope.docId, activeDb),
      resolveCloudDocAccess(activeDb, envelope.docId, envelope.actorUserId),
      loadUserAccess(activeDb, envelope.actorUserId),
      listActiveCloudDocEditorSessions(activeDb, envelope.docId, now),
    ]);
    if (!activeSessions.some((s) => s.room_id === envelope.editorRoomId)) {
      return;
    }
    const actorDecision = evaluateUserAccess(actorAccess, undefined);
    if (!socketAccess.allowed || socketAccess.role !== 'editor') {
      await rejectCloudDocLiveOpCas(activeDb, {
        opId: envelope.opId,
        allowedStatuses: ['pending_dispatch'],
        resultJson: buildRejectedOpResultJson(envelope.opId, 'socket_access_denied', 403),
        now: Date.now(),
      });
      await this.notifyCloudDocLiveOpEvent(activeDb, { opId: envelope.opId, docId: envelope.docId, status: 'rejected' });
      return;
    }
    if (!actorLive.allowed || actorLive.role !== 'editor' || !actorDecision.ok || actorAccess?.passwordMustChange) {
      await rejectCloudDocLiveOpCas(activeDb, {
        opId: envelope.opId,
        allowedStatuses: ['pending_dispatch'],
        resultJson: buildRejectedOpResultJson(envelope.opId, 'actor_access_denied', 403),
        now: Date.now(),
      });
      await this.notifyCloudDocLiveOpEvent(activeDb, { opId: envelope.opId, docId: envelope.docId, status: 'rejected' });
      return;
    }

    const claimedNow = Date.now();
    const claimed = await claimCloudDocLiveOpDispatchCas(activeDb, {
      opId: envelope.opId,
      targetPodId: this.podId,
      targetConnId: sub.connId,
      editorGeneration: envelope.editorGeneration,
      ackDeadlineAt: claimedNow + CLOUD_DOC_LIVE_OP_ACK_TIMEOUT_MS,
      now: claimedNow,
    });
    if (!claimed) {
      return;
    }
    const latestSubMeta = sub.docSubs.get(envelope.docId);
    if (
      sub.ws.readyState !== WebSocket.OPEN
      || !this.clients.has(sub.ws)
      || !latestSubMeta
      || latestSubMeta.editorGeneration !== envelope.editorGeneration
      || latestSubMeta.editorSessionKey !== envelope.editorSessionKey
      || latestSubMeta.editorRoomId !== envelope.editorRoomId
    ) {
      return;
    }
    if (this.liveOpConfig?.onBeforeDispatchSend) {
      const proceed = await this.liveOpConfig.onBeforeDispatchSend(envelope.opId).catch(() => false);
      if (!proceed) return;
    }
    safeSendWs(sub.ws, {
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP,
      docId: envelope.docId,
      opId: envelope.opId,
      editorGeneration: envelope.editorGeneration,
      editorSessionKey: envelope.editorSessionKey,
      editorRoomId: envelope.editorRoomId,
      sheetName: envelope.sheetName,
      cellRef: envelope.cellRef,
      value: envelope.value,
      ts: Date.now(),
    });
  }

  private static readonly TRUSTED_PRE_APPLY_REJECT_REASONS = new Set<string>([
    'rejected_before_apply',
    'missing_sheet',
    'invalid_range',
    'invalid_args',
    'view_mode',
    'stale_generation',
    'channel_not_ready',
    'editor_disposed',
    'target_verification_failed',
  ]);

  private async handleDocLiveAck(
    sub: ClientSubscription,
    ack: {
      docId: string;
      opId: string;
      editorGeneration: number;
      applied: boolean;
      reason?: string;
    },
  ): Promise<void> {
    const subMeta = sub.docSubs.get(ack.docId);
    if (!subMeta || subMeta.mode !== 'edit' || subMeta.editorGeneration !== ack.editorGeneration || !subMeta.editorRoomId) {
      return;
    }
    const activeDb = sub.db ?? this.db;
    if (!activeDb) return;

    const access = await this.enforceSubscriptionDocAccess(sub, ack.docId, activeDb);
    if (!access.allowed || access.role !== 'editor') {
      return;
    }

    const opRow = await findCloudDocLiveOpByOpId(activeDb, ack.docId, ack.opId);
    if (!opRow) return;
    if (
      opRow.target_pod_id !== this.podId
      || opRow.target_conn_id !== sub.connId
      || Number(opRow.editor_generation) !== ack.editorGeneration
      || opRow.editor_session_key !== subMeta.editorSessionKey
      || opRow.editor_room_id !== subMeta.editorRoomId
      || (opRow.status !== 'dispatched' && opRow.status !== 'outcome_unknown')
    ) {
      return;
    }

    // Post-dispatch actor ACL revocation MUST keep outcome_unknown (never prematurely reject/unlock
    // a potentially mutated editor); wait for genuine save proof or confirmed room closure.
    const [actorLive, actorAccess] = await Promise.all([
      resolveCloudDocAccess(activeDb, ack.docId, opRow.actor_user_id),
      loadUserAccess(activeDb, opRow.actor_user_id),
    ]);
    const actorDecision = evaluateUserAccess(actorAccess, undefined);
    if (!actorLive.allowed || actorLive.role !== 'editor' || !actorDecision.ok || actorAccess?.passwordMustChange) {
      if (opRow.status === 'dispatched') {
        await markDispatchedCloudDocLiveOpOutcomeUnknownCas(activeDb, {
          opId: ack.opId,
          now: Date.now(),
        });
      }
      return;
    }

    if (!ack.applied) {
      if (ack.reason && GlobalTaskHub.TRUSTED_PRE_APPLY_REJECT_REASONS.has(ack.reason)) {
        const rej = await rejectCloudDocLiveOpCas(activeDb, {
          opId: ack.opId,
          allowedStatuses: ['dispatched', 'outcome_unknown'],
          expectedEditorGeneration: ack.editorGeneration,
          resultJson: buildRejectedOpResultJson(ack.opId, ack.reason, 422),
          now: Date.now(),
        });
        if (rej) {
          await this.notifyCloudDocLiveOpEvent(activeDb, { opId: ack.opId, docId: ack.docId, status: rej.status });
        }
        return;
      }
      // Post-dispatch uncertain failure (e.g., plugin_ack_timeout / collabora_save_failed) keeps op
      // locked in outcome_unknown until real save proof or confirmed room closure.
      if (opRow.status === 'dispatched') {
        await markDispatchedCloudDocLiveOpOutcomeUnknownCas(activeDb, {
          opId: ack.opId,
          now: Date.now(),
        });
      }
      return;
    }

    const ackResult = await recordLiveClientAckAndMaybeFinalize({
      db: activeDb,
      opId: ack.opId,
      docId: ack.docId,
      editorGeneration: ack.editorGeneration,
      editorSessionKey: subMeta.editorSessionKey ?? '',
      editorRoomId: subMeta.editorRoomId,
    });
    if (ackResult.finalized && ackResult.row) {
      await this.notifyCloudDocLiveOpEvent(activeDb, {
        opId: ackResult.row.op_id,
        docId: ackResult.row.doc_id,
        status: ackResult.row.status,
      });
      return;
    }

    if (subMeta.engine === 'onlyoffice' && opRow.editor_session_key) {
      if (this.liveOpConfig?.onTriggerForcesave) {
        await this.liveOpConfig.onTriggerForcesave(opRow.editor_session_key, ack.opId).catch(() => {});
      } else if (this.liveOpConfig?.env) {
        await triggerOnlyOfficeForcesave(this.liveOpConfig.env, opRow.editor_session_key, ack.opId).catch(() => {});
      }
    }
  }

  async notifyServerDocUpdated(
    db: Database | null,
    serverId: string,
    filePath: string,
    originEditorSessionKey?: string,
    contentSha256?: string,
  ): Promise<void> {
    const activeDb = db ?? this.db ?? null;
    const envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'server_doc_updated' }> = {
      kind: 'server_doc_updated',
      serverId,
      path: filePath,
      ...(originEditorSessionKey ? { originEditorSessionKey } : {}),
      ...(contentSha256 ? { contentSha256 } : {}),
      ts: Date.now(),
    };
    await emitGlobalTaskPgNotify(activeDb, JSON.stringify(envelope)).catch(() => {});
    if (!this.pgListening) {
      await this.broadcastServerDocUpdated(envelope, activeDb ?? undefined);
    }
  }

  private async broadcastCloudDocUpdated(
    event: CloudDocUpdatedEvent,
    dbOverride?: Database,
  ): Promise<void> {
    const candidates = [...this.clients.values()].filter(
      (sub) => sub.ws.readyState === WebSocket.OPEN && sub.docSubs.has(event.docId),
    );
    if (candidates.length === 0) return;

    const frame: GlobalTaskServerFrame = {
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: event.docId,
      docVersion: event.docVersion,
      saveSeq: event.saveSeq,
      contentSha256: event.contentSha256,
      ...(event.originEditorSessionKey ? { originEditorSessionKey: event.originEditorSessionKey } : {}),
      ts: event.ts,
    };

    for (const sub of candidates) {
      if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) continue;
      const activeDb = dbOverride ?? sub.db ?? this.db;
      if (!activeDb) continue;
      const access = await this.enforceSubscriptionDocAccess(sub, event.docId, activeDb);
      if (!access.allowed) {
        continue;
      }
      safeSendWs(sub.ws, frame);
    }
  }

  private async verifyServerDocLiveAcl(
    db: Database,
    claims: DocWsSocketClaims,
  ): Promise<boolean> {
    if (claims.userId) {
      const userAccess = await loadUserAccess(db, claims.userId);
      const decision = evaluateUserAccess(userAccess, claims.iat ?? undefined);
      if (!decision.ok || userAccess?.passwordMustChange) return false;
      if (
        userAccess
        && userAccess.sessionsValidAfter > 0
        && (typeof claims.sva === 'number'
          ? userAccess.sessionsValidAfter > claims.sva
          : typeof claims.iat === 'number'
            ? claims.iat * 1000 < userAccess.sessionsValidAfter
            : true)
      ) {
        return false;
      }
    }
    if (claims.shareId) {
      const share = await getDocumentShareById(db, claims.shareId, claims.serverId);
      if (!share || share.revokedAt !== null || (share.expiresAt !== null && share.expiresAt <= Date.now())) {
        return false;
      }
      if (share.deviceLockEnabled && share.boundDeviceHash) {
        if (!claims.deviceTokenHash || share.boundDeviceHash !== claims.deviceTokenHash) {
          return false;
        }
      }
      if (share.shareMode === 'magic_invite' && share.redeemedByUserId) {
        const redeemedAccess = await loadUserAccess(db, share.redeemedByUserId);
        const decision = evaluateUserAccess(redeemedAccess, undefined);
        if (!decision.ok) return false;
        if (
          redeemedAccess
          && redeemedAccess.sessionsValidAfter > 0
          && (typeof claims.sva === 'number'
            ? redeemedAccess.sessionsValidAfter > claims.sva
            : typeof claims.iat === 'number'
              ? claims.iat * 1000 < redeemedAccess.sessionsValidAfter
              : true)
        ) {
          return false;
        }
      }
    }
    if (this.serverDocAccessVerifier) {
      const res = await this.serverDocAccessVerifier(db, claims);
      return res.allowed;
    }
    const eff = await resolveEffectiveDocumentAccess(db, {
      serverId: claims.serverId,
      userId: claims.userId ?? null,
      externalShareToken: claims.externalShareToken ?? null,
      deviceToken: claims.deviceToken ?? null,
      filePath: claims.path,
      userSva: claims.sva ?? null,
      userIssuedAt: claims.iat ?? null,
    });
    return eff.allowed && Boolean(eff.role);
  }

  private async broadcastServerDocUpdated(
    event: ServerDocUpdatedEvent,
    dbOverride?: Database,
  ): Promise<void> {
    const candidates = [...this.docWsClients.values()].filter(
      (sub) =>
        sub.ws.readyState === WebSocket.OPEN
        && sub.claims.serverId === event.serverId
        && sub.claims.path === event.path,
    );
    if (candidates.length === 0) return;

    const frame: GlobalTaskServerFrame = {
      type: GLOBAL_TASK_MODE_MSG.SERVER_DOC_UPDATED,
      serverId: event.serverId,
      path: event.path,
      ...(event.originEditorSessionKey ? { originEditorSessionKey: event.originEditorSessionKey } : {}),
      ...(event.contentSha256 ? { contentSha256: event.contentSha256 } : {}),
      ts: event.ts,
    };

    for (const sub of candidates) {
      if (sub.ws.readyState !== WebSocket.OPEN || !this.docWsClients.has(sub.ws)) continue;
      const activeDb = dbOverride ?? sub.db ?? this.db;
      if (!activeDb) continue;
      const allowed = await this.verifyServerDocLiveAcl(activeDb, sub.claims);
      if (!allowed) {
        this.docWsClients.delete(sub.ws);
        try { sub.ws.close(4003, 'share_revoked'); } catch { /* ignore */ }
        continue;
      }
      safeSendWs(sub.ws, frame);
    }
  }

  private canDeliverVerifiedRecipient(
    rec: VerifiedRecipientAccess,
    serverId: string,
    respectMuted: boolean,
    brainSession?: string,
  ): boolean {
    const { sub, entry } = rec;
    if (!this.clients.has(sub.ws) || sub.ws.readyState !== WebSocket.OPEN) return false;
    if (
      sub.effectiveAclGeneration !== rec.effectiveAclGeneration
      || sub.invalidationEpoch !== rec.invalidationEpoch
      || this.getUserEpochKey(sub.userId) !== rec.epochKey
    ) {
      return false;
    }
    if (rec.earliestExpiresAt !== null && Date.now() >= rec.earliestExpiresAt) return false;
    const liveEntry = sub.accessByServer.get(serverId);
    if (!liveEntry || !isClientAccessEntryEqual(liveEntry, entry)) return false;
    if (respectMuted && sub.mutedServerIds.has(serverId)) return false;
    if (respectMuted && brainSession && sub.mutedProjectKeys.has(`${serverId}\u0000${brainSession}`)) return false;
    if (brainSession !== undefined && !isBrainSessionAllowed(liveEntry, brainSession)) return false;
    return true;
  }

  private async collectAuthorizedRecipients(
    serverId: string,
    respectMuted: boolean,
    brainSession?: string,
    subset?: ReadonlySet<ClientSubscription>,
  ): Promise<VerifiedRecipientAccess[]> {
    const candidates = [...this.clients.values()].filter((sub) => {
      if (subset && !subset.has(sub)) return false;
      if (sub.ws.readyState !== WebSocket.OPEN) return false;
      const entry = sub.accessByServer.get(serverId);
      if (!entry) return false;
      if (brainSession !== undefined && !isBrainSessionAllowed(entry, brainSession)) return false;
      return true;
    });
    if (candidates.length === 0) return [];

    // Re-verify live DB access while sharing in-flight ACL lookups across concurrent broadcasts.
    const verifiedMap = await this.syncSubscriptionsBatch(candidates, true, false, false);

    const out: VerifiedRecipientAccess[] = [];
    for (const sub of candidates) {
      const check = verifiedMap.get(sub);
      if (!check) continue;
      const entry = sub.accessByServer.get(serverId);
      if (!entry) continue;
      const rec: VerifiedRecipientAccess = { ...check, entry };
      if (!this.canDeliverVerifiedRecipient(rec, serverId, respectMuted, brainSession)) continue;
      out.push(rec);
    }
    return out;
  }

  private async broadcastTaskUpsert(
    task: GlobalTaskSummaryRow,
    subset?: ReadonlySet<ClientSubscription>,
    allowAclRetry = true,
  ): Promise<void> {
    const recipients = await this.collectAuthorizedRecipients(task.serverId, true, task.brainSession, subset);
    if (recipients.length === 0) return;

    const scopedIndices: number[] = [];
    for (let i = 0; i < recipients.length; i += 1) {
      if (recipients[i]!.entry.scope === 'sessions' && task.scheduling) {
        scopedIndices.push(i);
      }
    }

    let depResolvedForRecipient: GlobalTaskSummaryRow[] | null = null;
    if (scopedIndices.length > 0 && task.scheduling) {
      const activeDb = recipients[0]!.sub.db ?? this.db ?? null;
      // Compute dependency visibility once per unique (allowedBrainSessions) signature across scoped recipients.
      const sigCache = new Map<string, GlobalTaskSummaryRow>();
      depResolvedForRecipient = new Array(recipients.length);
      for (const idx of scopedIndices) {
        const entry = recipients[idx]!.entry;
        const sessions = [...(entry.allowedBrainSessions ?? [])].sort();
        const sig = sessions.join('\u0000');
        let projected = sigCache.get(sig);
        if (!projected) {
          const accessMap = new Map([[task.serverId, { scope: 'sessions' as const, allowedBrainSessions: entry.allowedBrainSessions }]]);
          const res = await projectTasksSchedulingForAccess(activeDb, [task], accessMap);
          projected = res[0]!;
          sigCache.set(sig, projected);
        }
        depResolvedForRecipient[idx] = projected;
      }
    }

    const invalidatedForRetry = new Set<ClientSubscription>();
    for (let i = 0; i < recipients.length; i += 1) {
      const rec = recipients[i]!;
      if (!this.canDeliverVerifiedRecipient(rec, task.serverId, true, task.brainSession)) {
        if (rec.earliestExpiresAt !== null && Date.now() >= rec.earliestExpiresAt) {
          void this.applyAccessChanged({ userId: rec.sub.userId, serverId: task.serverId }).catch(() => {});
        } else if (
          allowAclRetry
          && this.clients.has(rec.sub.ws)
          && rec.sub.ws.readyState === WebSocket.OPEN
          && (rec.sub.effectiveAclGeneration !== rec.effectiveAclGeneration || this.getUserEpochKey(rec.sub.userId) !== rec.epochKey)
        ) {
          invalidatedForRetry.add(rec.sub);
        }
        continue;
      }
      const baseTask = depResolvedForRecipient?.[i] ?? task;
      const frame: GlobalTaskServerFrame = {
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: decorateTaskForClientAccess(baseTask, rec.entry),
      };
      safeSendWs(rec.sub.ws, frame);
    }

    if (invalidatedForRetry.size > 0 && allowAclRetry) {
      await this.broadcastTaskUpsert(task, invalidatedForRetry, false);
    }
  }

  private async broadcastBrainText(event: GlobalTaskBrainTextEvent): Promise<void> {
    const recipients = await this.collectAuthorizedRecipients(event.serverId, true, event.sessionName);
    if (recipients.length === 0) return;
    const frame: GlobalTaskServerFrame = { type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT, event };
    for (const rec of recipients) {
      if (!this.canDeliverVerifiedRecipient(rec, event.serverId, true, event.sessionName)) continue;
      safeSendWs(rec.sub.ws, frame);
    }
  }

  private async broadcastBrainState(event: GlobalTaskBrainStateEvent): Promise<void> {
    const recipients = await this.collectAuthorizedRecipients(event.serverId, true, event.sessionName);
    if (recipients.length === 0) return;
    const frame: GlobalTaskServerFrame = {
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: event.serverId,
      sessionName: event.sessionName,
      state: event.state,
      ts: event.ts,
    };
    for (const rec of recipients) {
      // Org-oversight admins see task cards in Global Task Mode but never live
      // Aggregated Workbench brain presence unless they also hold a direct share.
      if (!hasDirectSessionAccessForEntry(rec.entry, event.sessionName)) continue;
      if (!this.canDeliverVerifiedRecipient(rec, event.serverId, true, event.sessionName)) continue;
      safeSendWs(rec.sub.ws, frame);
    }
  }

  private async broadcastServerState(serverId: string, online: boolean): Promise<void> {
    const recipients = await this.collectAuthorizedRecipients(serverId, false);
    if (recipients.length === 0) return;
    const frame: GlobalTaskServerFrame = { type: GLOBAL_TASK_MODE_MSG.SERVER_STATE, serverId, online };
    for (const rec of recipients) {
      if (!this.canDeliverVerifiedRecipient(rec, serverId, false)) continue;
      safeSendWs(rec.sub.ws, frame);
    }
  }

  private async broadcastAskAnswerResolved(
    envelope: Extract<GlobalTaskNotifyEnvelope, { kind: 'ask_answer_resolved' }>,
  ): Promise<void> {
    const frame: GlobalTaskServerFrame = {
      type: ASK_ANSWER_RESOLVED_MSG,
      serverId: envelope.serverId,
      sessionName: envelope.item.sessionName,
      ...(envelope.item.toolUseId ? { toolUseId: envelope.item.toolUseId } : {}),
      ...(envelope.item.eventId ? { eventId: envelope.item.eventId } : {}),
      ...(envelope.item.questionEventIdHash ? { questionEventIdHash: envelope.item.questionEventIdHash } : {}),
      ...(envelope.item.answer !== undefined ? { answer: envelope.item.answer } : {}),
      disposition: envelope.item.disposition,
      resolvedAt: envelope.item.resolvedAt,
    };

    if (envelope.isPrivate) {
      if (!envelope.ownerUserId) return;
      const candidates = [...this.clients.values()].filter(
        (sub) => sub.ws.readyState === WebSocket.OPEN && sub.userId === envelope.ownerUserId,
      );
      if (candidates.length === 0) return;
      const activeDb = candidates[0]!.db;
      const userAccess = await loadUserAccess(activeDb, envelope.ownerUserId);
      const decision = evaluateUserAccess(userAccess, undefined);
      if (!decision.ok) {
        for (const sub of candidates) {
          this.clients.delete(sub.ws);
          try { sub.ws.close(1008, 'account_inactive'); } catch { /* ignore */ }
        }
        return;
      }
      for (const sub of candidates) {
        if (this.clients.has(sub.ws) && sub.ws.readyState === WebSocket.OPEN) {
          safeSendWs(sub.ws, frame);
        }
      }
      return;
    }

    const recipients = await this.collectAuthorizedRecipients(envelope.serverId, false);
    if (recipients.length === 0) return;
    for (const rec of recipients) {
      if (!hasDirectSessionAccessForEntry(rec.entry, envelope.item.sessionName)) continue;
      if (!this.canDeliverVerifiedRecipient(rec, envelope.serverId, true, envelope.item.sessionName)) continue;
      safeSendWs(rec.sub.ws, frame);
    }
  }

  private async broadcastUserNotification(userId: string, event: GlobalTaskNotificationEvent): Promise<void> {
    const candidates = [...this.clients.values()].filter(
      (sub) => sub.ws.readyState === WebSocket.OPEN && sub.userId === userId,
    );
    if (candidates.length === 0) return;

    const activeDb = candidates[0]!.db;
    const userAccess = await loadUserAccess(activeDb, userId);
    const decision = evaluateUserAccess(userAccess, undefined);
    if (!decision.ok) {
      for (const sub of candidates) {
        this.clients.delete(sub.ws);
        try { sub.ws.close(1008, 'account_inactive'); } catch { /* ignore */ }
      }
      return;
    }

    const frame: GlobalTaskServerFrame = { type: GLOBAL_TASK_MODE_MSG.NOTIFICATION, event };
    for (const sub of candidates) {
      if (this.clients.has(sub.ws) && sub.ws.readyState === WebSocket.OPEN) {
        safeSendWs(sub.ws, frame);
      }
    }
  }
}

export const globalTaskHub = new GlobalTaskHub();
