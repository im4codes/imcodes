import { WebSocket } from 'ws';
import { createHash, randomUUID } from 'node:crypto';
import {
  GLOBAL_TASK_BRAIN_TEXT_MAX_CHARS,
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_NOTIFY_CHANNEL,
  GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
  serializeBoundedPgNotifyPayload,
  truncateGlobalBrainText,
  type CloudDocUpdatedEvent,
  type GlobalTaskBrainTextEvent,
  type GlobalTaskNotificationEvent,
  type GlobalTaskServerFrame,
  type GlobalTaskSummaryRow,
  type ServerDocUpdatedEvent,
} from '../../../shared/global-task-mode.js';
import type { PushNotificationType } from '../../../shared/push-notifications.js';
import type { Database } from '../db/client.js';
import { pushStreamHub, type PushStreamHub } from './push-stream-hub.js';
import {
  emitGlobalTaskPgNotify,
  getGlobalTaskSummaryForServerTask,
  getServerMetaForGlobalTask,
  listGlobalTaskSnapshotForUser,
  resolveAuthorizedFullServersForUser,
} from '../db/global-task-summaries.js';
import {
  deleteCloudDocLiveSocket,
  deleteCloudDocLiveSocketsForConn,
  parseCloudDocVersion,
  resolveCloudDocAccess,
  upsertCloudDocLiveSocket,
} from '../db/cloud-docs.js';
import { getDocumentShareById, resolveEffectiveDocumentAccess } from '../db/document-sharing.js';
import { evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import logger from '../util/logger.js';

interface CloudDocSubMeta {
  editorGeneration: number;
  editorSessionKey: string | null;
  engine: string | null;
  mode: string | null;
}

interface ClientSubscription {
  ws: WebSocket;
  connId: string;
  userId: string;
  db: Database;
  sessionEpoch: number;
  serverIds: Set<string>;
  mutedServerIds: Set<string>;
  docSubs: Map<string, CloudDocSubMeta>;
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
  | { kind: 'server_state'; serverId: string; online: boolean; ts: number }
  | {
    kind: 'notification';
    userId: string;
    eventId: string;
    title: string;
    body: string;
    notificationType?: PushNotificationType;
    serverId?: string;
    session?: string;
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
  | ({ kind: 'server_doc_updated' } & ServerDocUpdatedEvent);

const RECONNECT_INITIAL_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const MAX_MUTED_IDS = 1000;
const MAX_NOTIFICATION_EVENT_ID_BYTES = 128;
const MAX_NOTIFICATION_TITLE_CHARS = 200;
const MAX_NOTIFICATION_DATA_FIELD_CHARS = 256;
const ALLOWED_PUSH_STREAM_DATA_KEYS = new Set(['serverId', 'session', 'taskId', 'type']);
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
    out[key] = truncateGlobalBrainText(val, MAX_NOTIFICATION_DATA_FIELD_CHARS);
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
  private reconnectAttempts = 0;
  private hasConnectedPgBefore = false;
  private running = false;
  private startGeneration = 0;
  private pgListening = false;
  private connectionString: string | undefined;
  private db: Database | undefined;
  private pushStreamTarget: PushStreamHub;

  constructor(options?: { pushStreamHub?: PushStreamHub }) {
    this.pushStreamTarget = options?.pushStreamHub ?? pushStreamHub;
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
    this.db = db;
    this.running = true;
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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const client = this.listenerClient;
    this.listenerClient = null;
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
    for (const [ws] of [...this.clients]) {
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

      const onDisconnect = () => {
        if (this.listenerClient === client) {
          this.listenerClient = null;
          this.pgListening = false;
          try { void client.end(); } catch { /* ignore */ }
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

  async handleConnection(ws: WebSocket, userId: string, db: Database, sessionEpoch = 0): Promise<void> {
    if (!this.db) this.db = db;
    const sub: ClientSubscription = {
      ws,
      connId: randomUUID().slice(0, 12),
      userId,
      db,
      sessionEpoch,
      serverIds: new Set<string>(),
      mutedServerIds: new Set<string>(),
      docSubs: new Map(),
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
        const meta: CloudDocSubMeta = {
          editorGeneration: typeof msg.editorGeneration === 'number' && Number.isFinite(msg.editorGeneration)
            ? Math.trunc(msg.editorGeneration)
            : 0,
          editorSessionKey: typeof msg.editorSessionKey === 'string' && msg.editorSessionKey.trim()
            ? msg.editorSessionKey.trim()
            : null,
          engine: typeof msg.engine === 'string' ? msg.engine : null,
          mode: typeof msg.mode === 'string' ? msg.mode : null,
        };
        void this.handleDocSubscribe(sub, docId, meta).catch((err) => {
          logger.warn({ err, userId, docId }, 'Failed handling cloud_doc.subscribe');
        });
        return;
      }
      if (msg.type === GLOBAL_TASK_MODE_MSG.DOC_UNSUBSCRIBE) {
        const docId = typeof msg.docId === 'string' ? msg.docId.trim() : '';
        if (!docId) return;
        sub.docSubs.delete(docId);
        void deleteCloudDocLiveSocket(sub.db, this.podId, sub.connId, docId).catch(() => {});
      }
    });

    const cleanup = () => {
      this.clients.delete(ws);
      if (sub.docSubs.size > 0) {
        sub.docSubs.clear();
        // Delete ONLY from cloud_doc_live_sockets; NEVER touch cloud_doc_editor_sessions on ws.close.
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

  private async verifyUserCloudDocLiveAccess(
    db: Database,
    userId: string,
    sessionEpoch: number,
    docId: string,
  ): Promise<{ allowed: true; role: string; docVersion: number; saveSeq: number } | { allowed: false }> {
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

  private async handleDocSubscribe(sub: ClientSubscription, docId: string, meta: CloudDocSubMeta): Promise<void> {
    if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) return;
    const live = await this.verifyUserCloudDocLiveAccess(sub.db, sub.userId, sub.sessionEpoch, docId);
    if (!live.allowed) {
      sub.docSubs.delete(docId);
      this.clients.delete(sub.ws);
      try { sub.ws.close(4003, 'share_revoked'); } catch { /* ignore */ }
      return;
    }
    if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) return;
    sub.docSubs.set(docId, meta);
    const now = Date.now();
    await upsertCloudDocLiveSocket(sub.db, {
      docId,
      podId: this.podId,
      connId: sub.connId,
      userId: sub.userId,
      role: live.role,
      editorGeneration: meta.editorGeneration,
      editorSessionKey: meta.editorSessionKey,
      engine: meta.engine,
      mode: meta.mode,
      expiresAt: now + 4 * 3600_000,
      lastSeenAt: now,
    }).catch(() => {});
    safeSendWs(sub.ws, {
      type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK,
      docId,
      docVersion: live.docVersion,
      saveSeq: live.saveSeq,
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

  async broadcastDocResync(dbOverride?: Database): Promise<void> {
    const ts = Date.now();
    const frame: GlobalTaskServerFrame = { type: GLOBAL_TASK_MODE_MSG.DOC_RESYNC, ts };
    for (const sub of [...this.clients.values()]) {
      if (sub.docSubs.size === 0 || sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) {
        continue;
      }
      const activeDb = dbOverride ?? sub.db ?? this.db;
      if (!activeDb) continue;
      let revokedDocId: string | null = null;
      for (const docId of [...sub.docSubs.keys()]) {
        const live = await this.verifyUserCloudDocLiveAccess(activeDb, sub.userId, sub.sessionEpoch, docId);
        if (!live.allowed) {
          revokedDocId = docId;
          break;
        }
      }
      if (revokedDocId !== null) {
        sub.docSubs.delete(revokedDocId);
        this.clients.delete(sub.ws);
        void deleteCloudDocLiveSocketsForConn(activeDb, this.podId, sub.connId).catch(() => {});
        try { sub.ws.close(4003, 'share_revoked'); } catch { /* ignore */ }
        continue;
      }
      if (sub.ws.readyState === WebSocket.OPEN && this.clients.has(sub.ws)) {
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

  private async sendSnapshotToClient(sub: ClientSubscription): Promise<void> {
    if (sub.ws.readyState !== WebSocket.OPEN) return;
    const snapshot = await listGlobalTaskSnapshotForUser(sub.db, sub.userId, [...sub.mutedServerIds]);
    sub.serverIds = new Set(snapshot.servers.map((s) => s.id));
    if (sub.ws.readyState !== WebSocket.OPEN) return;
    safeSendWs(sub.ws, {
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ...snapshot,
    });
  }

  /**
   * Collect distinct active user IDs holding live Global Task Mode connections.
   */
  collectLiveUserIds(out: Set<string>): void {
    for (const sub of this.clients.values()) {
      if (sub.ws.readyState === WebSocket.OPEN) out.add(sub.userId);
    }
  }

  hasLiveUserSocket(userId: string): boolean {
    for (const sub of this.clients.values()) {
      if (sub.ws.readyState === WebSocket.OPEN && sub.userId === userId) return true;
    }
    return false;
  }

  /**
   * Immediately close live Global Task Mode sockets belonging to disabled/inactive accounts.
   */
  closeInactiveUserSockets(inactiveUserIds: ReadonlySet<string>): number {
    if (inactiveUserIds.size === 0) return 0;
    let closed = 0;
    for (const [ws, sub] of [...this.clients]) {
      if (!inactiveUserIds.has(sub.userId)) continue;
      this.clients.delete(ws);
      closed += 1;
      try { ws.close(1008, 'account_inactive'); } catch { /* ignore */ }
    }
    return closed;
  }

  /**
   * Close Global Task Mode sockets minted before `userValidAfter.get(userId)` (e.g. password reset/change).
   */
  closeBrowserSocketsForSessionReset(userValidAfter: ReadonlyMap<string, number>, reason = 'session_revoked'): number {
    if (userValidAfter.size === 0) return 0;
    let closed = 0;
    for (const [ws, sub] of [...this.clients]) {
      const minValidAfter = userValidAfter.get(sub.userId);
      if (minValidAfter === undefined || minValidAfter <= 0) continue;
      if (sub.sessionEpoch >= minValidAfter) continue;
      this.clients.delete(ws);
      closed += 1;
      try { ws.close(4003, reason); } catch { /* ignore */ }
    }
    return closed;
  }

  /**
   * Re-sync a specific user's authorized servers and push a fresh filtered snapshot if access changed.
   */
  async refreshUserAuthorization(userId: string, pushSnapshotIfChanged = true): Promise<void> {
    const subs = [...this.clients.values()].filter((sub) => sub.userId === userId);
    if (subs.length === 0) return;
    await this.syncSubscriptionsBatch(subs, pushSnapshotIfChanged, pushSnapshotIfChanged);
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
    if (this.clients.size === 0) return;
    const targets = [...this.clients.values()].filter((sub) => {
      if (scope.userId && sub.userId !== scope.userId) return false;
      return true;
    });
    if (targets.length === 0) return;
    await this.syncSubscriptionsBatch(targets, true, true);
  }

  private async syncSubscriptionsBatch(
    subs: ClientSubscription[],
    pushSnapshotOnLoss: boolean,
    pushSnapshotOnGain: boolean,
  ): Promise<void> {
    const authCache = new Map<string, { allowed: boolean; serverIds: Set<string> }>();
    for (const sub of subs) {
      if (sub.ws.readyState !== WebSocket.OPEN || !this.clients.has(sub.ws)) continue;
      let resolved = authCache.get(sub.userId);
      if (!resolved) {
        const userAccess = await loadUserAccess(sub.db, sub.userId);
        const decision = evaluateUserAccess(userAccess, undefined);
        if (!decision.ok) {
          resolved = { allowed: false, serverIds: new Set<string>() };
        } else {
          const servers = await resolveAuthorizedFullServersForUser(sub.db, sub.userId);
          resolved = { allowed: true, serverIds: new Set(servers.map((s) => s.id)) };
        }
        authCache.set(sub.userId, resolved);
      }

      if (!resolved.allowed) {
        this.clients.delete(sub.ws);
        try { sub.ws.close(1008, 'account_inactive'); } catch { /* ignore */ }
        continue;
      }

      const lostAccess = [...sub.serverIds].some((id) => !resolved.serverIds.has(id));
      const gainedAccess = [...resolved.serverIds].some((id) => !sub.serverIds.has(id));
      sub.serverIds = new Set(resolved.serverIds);
      if ((lostAccess && pushSnapshotOnLoss) || (gainedAccess && pushSnapshotOnGain)) {
        await this.sendSnapshotToClient(sub);
      }
    }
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
      const row = activeDb
        ? (await getGlobalTaskSummaryForServerTask(activeDb, serverId, taskId)) ?? fallbackRow ?? null
        : (fallbackRow ?? null);
      if (row) await this.broadcastTaskUpsert(row);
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

  async notifyPushNotification(
    db: Database | null,
    input: {
      userId: string;
      eventId: string;
      title: string;
      body: string;
      notificationType?: PushNotificationType;
      serverId?: string;
      session?: string;
      taskId?: string;
      eventType?: string;
      ts?: number;
    },
  ): Promise<void> {
    if (!input.userId || !input.eventId || !input.title) return;
    const activeDb = db ?? this.db ?? null;
    const boundedTitle = truncateGlobalBrainText(input.title, MAX_NOTIFICATION_TITLE_CHARS) || 'Notification';
    const boundedEventId = boundNotificationEventId(input.eventId);
    const notifyObj = {
      kind: 'notification' as const,
      userId: input.userId,
      eventId: boundedEventId,
      title: boundedTitle,
      body: input.body ?? '',
      ...(input.notificationType ? { notificationType: input.notificationType } : {}),
      ...(input.serverId ? { serverId: truncateGlobalBrainText(input.serverId, MAX_NOTIFICATION_DATA_FIELD_CHARS) } : {}),
      ...(input.session ? { session: truncateGlobalBrainText(input.session, MAX_NOTIFICATION_DATA_FIELD_CHARS) } : {}),
      ...(input.taskId ? { taskId: truncateGlobalBrainText(input.taskId, MAX_NOTIFICATION_DATA_FIELD_CHARS) } : {}),
      ...(input.eventType ? { eventType: truncateGlobalBrainText(input.eventType, MAX_NOTIFICATION_DATA_FIELD_CHARS) } : {}),
      ts: Number(input.ts ?? Date.now()) || Date.now(),
    };
    const boundedJson = serializeBoundedPushEnvelope(notifyObj, GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    await emitGlobalTaskPgNotify(activeDb, boundedJson);

    if (!this.pgListening) {
      const parsed = JSON.parse(boundedJson) as Extract<GlobalTaskNotifyEnvelope, { kind: 'notification' }>;
      await this.broadcastUserNotification(parsed.userId, {
        eventId: parsed.eventId,
        title: parsed.title,
        body: parsed.body,
        ...(parsed.notificationType ? { notificationType: parsed.notificationType } : {}),
        ...(parsed.serverId ? { serverId: parsed.serverId } : {}),
        ...(parsed.session ? { session: parsed.session } : {}),
        ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
        ...(parsed.eventType ? { eventType: parsed.eventType } : {}),
        ts: parsed.ts,
      });
    }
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
      const activeDb = dbOverride ?? this.db ?? this.clients.values().next().value?.db;
      if (!activeDb || !parsed.serverId || !parsed.taskId) return;
      const row = await getGlobalTaskSummaryForServerTask(activeDb, parsed.serverId, parsed.taskId);
      if (row) await this.broadcastTaskUpsert(row);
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

    if (parsed.kind === 'server_state' && parsed.serverId) {
      await this.broadcastServerState(parsed.serverId, Boolean(parsed.online));
      return;
    }

    if (parsed.kind === 'notification') {
      if (!parsed.userId || !parsed.eventId || !parsed.title) return;
      await this.broadcastUserNotification(parsed.userId, {
        eventId: parsed.eventId,
        title: parsed.title,
        body: typeof parsed.body === 'string' ? parsed.body : '',
        ...(parsed.notificationType ? { notificationType: parsed.notificationType } : {}),
        ...(parsed.serverId ? { serverId: parsed.serverId } : {}),
        ...(parsed.session ? { session: parsed.session } : {}),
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

    if (parsed.kind === 'server_doc_updated' && parsed.serverId && parsed.path) {
      await this.broadcastServerDocUpdated(parsed, dbOverride);
    }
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
      const live = await this.verifyUserCloudDocLiveAccess(activeDb, sub.userId, sub.sessionEpoch, event.docId);
      if (!live.allowed) {
        sub.docSubs.delete(event.docId);
        this.clients.delete(sub.ws);
        void deleteCloudDocLiveSocketsForConn(activeDb, this.podId, sub.connId).catch(() => {});
        try { sub.ws.close(4003, 'share_revoked'); } catch { /* ignore */ }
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

  private async collectAuthorizedRecipients(
    serverId: string,
    respectMuted: boolean,
  ): Promise<ClientSubscription[]> {
    const candidates = [...this.clients.values()].filter((sub) => {
      if (sub.ws.readyState !== WebSocket.OPEN) return false;
      if (!sub.serverIds.has(serverId)) return false;
      return true;
    });
    if (candidates.length === 0) return [];

    // Re-verify live DB access for every candidate user before delivering any event
    // so team_members removal, server revocation, or account disablement stops pushes
    // immediately even across pods or direct DB updates, and purges stale client caches.
    await this.syncSubscriptionsBatch(candidates, true, false);

    return candidates.filter((sub) => (
      this.clients.has(sub.ws)
      && sub.ws.readyState === WebSocket.OPEN
      && sub.serverIds.has(serverId)
      && (!respectMuted || !sub.mutedServerIds.has(serverId))
    ));
  }

  private async broadcastTaskUpsert(task: GlobalTaskSummaryRow): Promise<void> {
    const recipients = await this.collectAuthorizedRecipients(task.serverId, true);
    if (recipients.length === 0) return;
    const frame: GlobalTaskServerFrame = { type: GLOBAL_TASK_MODE_MSG.UPSERT, task };
    for (const sub of recipients) {
      safeSendWs(sub.ws, frame);
    }
  }

  private async broadcastBrainText(event: GlobalTaskBrainTextEvent): Promise<void> {
    const recipients = await this.collectAuthorizedRecipients(event.serverId, true);
    if (recipients.length === 0) return;
    const frame: GlobalTaskServerFrame = { type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT, event };
    for (const sub of recipients) {
      safeSendWs(sub.ws, frame);
    }
  }

  private async broadcastServerState(serverId: string, online: boolean): Promise<void> {
    const recipients = await this.collectAuthorizedRecipients(serverId, false);
    if (recipients.length === 0) return;
    const frame: GlobalTaskServerFrame = { type: GLOBAL_TASK_MODE_MSG.SERVER_STATE, serverId, online };
    for (const sub of recipients) {
      safeSendWs(sub.ws, frame);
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
