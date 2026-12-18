import { randomBytes } from 'node:crypto';
import type WebSocket from 'ws';
import type { Database } from '../db/client.js';
import { describeActionPayload, gateMachineAction } from '../security/machine-action-gate.js';
import { resolveControlledMachineOperatorAccess } from '../share/machine-access.js';
import {
  MACHINE_ACTION,
  MACHINE_DENIAL_REASON,
  evaluateMachineAction,
} from '../../../shared/machine-access-policy.js';
import {
  KVM_ERROR,
  KVM_FRAME_MIME_TYPE,
  KVM_LIMITS,
  KVM_MSG,
  KVM_STREAM_STATE,
  hasKvmMessageCapability,
  isKvmNamespaceType,
  isLongRunningKvmMessage,
  validateKvmInboundMessage,
  validateKvmOutboundMessage,
  type KvmAtxRequestMessage,
  type KvmAtxResponseMessage,
  type KvmCapability,
  type KvmErrorCode,
  type KvmFrameMessage,
  type KvmHidResponseMessage,
  type KvmMsdRequestMessage,
  type KvmMsdResponseMessage,
  type KvmOutboundMessage,
  type KvmStateMessage,
} from '../../../shared/kvm.js';
import logger from '../util/logger.js';

export type KvmAdmissionOutcome =
  | { allowed: true }
  | {
      allowed: false;
      code:
        | typeof KVM_ERROR.TARGET_FORBIDDEN
        | typeof KVM_ERROR.EXEC_DISABLED
        | typeof KVM_ERROR.RATE_LIMITED
        | typeof KVM_ERROR.AUTHORITY_REVOKED;
    };

export interface KvmRouterHooks {
  serverId(): string;
  database(): Database | null;
  daemonAvailable(): boolean;
  daemonSupportsKvm(): boolean;
  daemonCapabilities(): KvmCapability[];
  daemonGeneration(): number;
  sendDaemon(message: Record<string, unknown>, generation: number): boolean;
  sendBrowser(socket: WebSocket, message: Record<string, unknown>): void;
  browserBufferedBytes?(socket: WebSocket): number;
  daemonBufferedBytes?(): number;
  browserBackpressureLimitBytes?: number;
  browserSevereBackpressureLimitBytes?: number;
  daemonBackpressureLimitBytes?: number;
  isShareScopedSocket?(socket: WebSocket): boolean;
  authorizeKvmAction?(
    userId: string,
    msgType: string,
    payloadSummary: ReturnType<typeof describeActionPayload>,
    viaGate: boolean,
  ): Promise<KvmAdmissionOutcome>;
  audit?(event: string, fields: Readonly<Record<string, string | number | boolean>>): void;
}

interface KvmViewerRoute {
  serverViewerId: string;
  clientViewerId: string;
  userId: string;
  socket: WebSocket;
  daemonGeneration: number;
  globalEpoch: number;
  userRevokeEpoch: number;
  awaitingKeyframe: boolean;
  lastAuthorizedAt: number;
}

interface PendingDaemonStop {
  serverViewerId: string;
  clientViewerId: string;
  socket: WebSocket;
  daemonGeneration: number;
}

interface KvmSocketAuthEntry {
  ts: number;
  daemonGeneration: number;
  globalEpoch: number;
  userRevokeEpoch: number;
}

interface PendingWsRequest {
  socket: WebSocket;
  userId: string;
  msgType: string;
  clientRequestId?: string;
  clientViewerId?: string;
  daemonGeneration: number;
  createdAt: number;
  expiresAt: number;
}

interface PendingHttpRequest {
  daemonGeneration: number;
  resolve: (response: KvmOutboundMessage | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const HID_AUTH_RECHECK_INTERVAL_MS = 5_000;

export class KvmRouter {
  private readonly viewersByServerId = new Map<string, KvmViewerRoute>();
  private readonly viewersBySocket = new Map<WebSocket, Map<string, KvmViewerRoute>>();
  private readonly pendingWsRequests = new Map<string, PendingWsRequest>();
  private readonly pendingHttpRequests = new Map<string, PendingHttpRequest>();
  private readonly socketLanes = new WeakMap<WebSocket, Promise<void>>();
  private readonly socketEpochs = new WeakMap<WebSocket, number>();
  private readonly droppedSockets = new WeakSet<WebSocket>();
  private readonly latestStartSeqBySocketViewer = new WeakMap<WebSocket, Map<string, number>>();
  private readonly latestStopSeqBySocketViewer = new WeakMap<WebSocket, Map<string, number>>();
  private readonly cancelledPendingStarts = new WeakMap<WebSocket, Map<string, number>>();
  private readonly socketAuthCache = new WeakMap<WebSocket, Map<string, KvmSocketAuthEntry>>();
  private readonly userRevokeEpochs = new Map<string, number>();
  private readonly latestRevalidateSeqByUser = new Map<string, number>();
  private readonly inFlightDirectAuth = new Map<string, Promise<KvmAdmissionOutcome>>();
  private readonly pendingDaemonStops = new Set<PendingDaemonStop>();
  private currentDaemonGeneration = 0;
  private globalEpoch = 0;
  private nextControlSeq = 0;
  private nextRevalidateSeq = 0;
  private liveCapabilities: KvmCapability[] | null = null;
  private lastState: KvmStateMessage | null = null;
  private droppedFrames = 0;

  constructor(private readonly hooks: KvmRouterHooks) {}

  handlesType(type: unknown): boolean {
    return isKvmNamespaceType(type);
  }

  activeViewerCount(): number {
    return this.viewersByServerId.size;
  }

  droppedFramesCount(): number {
    return this.droppedFrames;
  }

  getLastState(): KvmStateMessage | null {
    return this.lastState;
  }

  effectiveCapabilities(): KvmCapability[] {
    return this.liveCapabilities ? [...this.liveCapabilities] : this.hooks.daemonCapabilities();
  }

  setDaemonGeneration(generation: number): void {
    const changed = this.currentDaemonGeneration !== generation;
    this.currentDaemonGeneration = generation;
    this.globalEpoch += 1;
    this.lastState = null;
    this.liveCapabilities = null;
    this.inFlightDirectAuth.clear();
    for (const entry of this.pendingDaemonStops) {
      if (entry.daemonGeneration !== generation) {
        this.pendingDaemonStops.delete(entry);
      }
    }
    this.clearPendingHttpRequests();
    this.clearPendingWsRequests(KVM_ERROR.OFFLINE, 'controlled node connection replaced');
    if (changed) {
      this.evictStaleGenerationViewers(generation);
    }
  }

  suspendDaemonGeneration(generation: number): void {
    if (this.currentDaemonGeneration !== generation) return;
    this.globalEpoch += 1;
    this.lastState = null;
    this.liveCapabilities = null;
    this.inFlightDirectAuth.clear();
    for (const entry of this.pendingDaemonStops) {
      if (entry.daemonGeneration === generation) {
        this.pendingDaemonStops.delete(entry);
      }
    }
    this.clearPendingHttpRequests();
    this.clearPendingWsRequests(KVM_ERROR.OFFLINE, 'controlled node disconnected');
    const routes = [...this.viewersByServerId.values()];
    this.viewersByServerId.clear();
    this.viewersBySocket.clear();
    const notifiedSockets = new Set<WebSocket>();
    for (const route of routes) {
      if (notifiedSockets.has(route.socket)) continue;
      notifiedSockets.add(route.socket);
      this.sendStateError(
        route.socket,
        KVM_STREAM_STATE.UNAVAILABLE,
        KVM_ERROR.OFFLINE,
        'controlled node disconnected',
      );
    }
  }

  stopAll(reason: KvmErrorCode = KVM_ERROR.AUTHORITY_REVOKED): void {
    this.globalEpoch += 1;
    this.lastState = null;
    this.liveCapabilities = null;
    this.inFlightDirectAuth.clear();
    const routes = [...this.viewersByServerId.values()];
    this.viewersByServerId.clear();
    this.viewersBySocket.clear();
    this.clearPendingHttpRequests();
    this.clearPendingWsRequests(reason, 'KVM session terminated');
    const canStopDaemon = this.hooks.daemonAvailable()
      && reason !== KVM_ERROR.OFFLINE;
    const gen = this.currentDaemonGeneration;
    this.flushPendingDaemonStops();
    if (!canStopDaemon) {
      this.pendingDaemonStops.clear();
    }
    const notifiedSockets = new Set<WebSocket>();
    for (const route of routes) {
      if (canStopDaemon && route.daemonGeneration === gen) {
        const sent = this.hooks.sendDaemon(
          { type: KVM_MSG.STOP, viewerId: route.serverViewerId },
          gen,
        );
        if (!sent && this.hooks.daemonAvailable() && this.hooks.daemonGeneration() === gen) {
          this.pendingDaemonStops.add({
            serverViewerId: route.serverViewerId,
            clientViewerId: route.clientViewerId,
            socket: route.socket,
            daemonGeneration: gen,
          });
        }
      }
      if (notifiedSockets.has(route.socket)) continue;
      notifiedSockets.add(route.socket);
      this.sendStateError(
        route.socket,
        reason === KVM_ERROR.OFFLINE ? KVM_STREAM_STATE.UNAVAILABLE : KVM_STREAM_STATE.STOPPED,
        reason,
        'KVM session terminated',
      );
    }
  }

  dropSocket(socket: WebSocket): void {
    this.droppedSockets.add(socket);
    this.socketEpochs.set(socket, (this.socketEpochs.get(socket) ?? 0) + 1);
    this.socketAuthCache.delete(socket);
    this.cancelledPendingStarts.delete(socket);
    for (const [reqId, pending] of this.pendingWsRequests) {
      if (pending.socket === socket) {
        this.pendingWsRequests.delete(reqId);
      }
    }
    const socketViewers = this.viewersBySocket.get(socket);
    const canStopDaemon = this.hooks.daemonAvailable();
    const gen = this.currentDaemonGeneration;
    if (socketViewers) {
      this.viewersBySocket.delete(socket);
      for (const route of socketViewers.values()) {
        if (this.viewersByServerId.get(route.serverViewerId) === route) {
          this.viewersByServerId.delete(route.serverViewerId);
        }
        if (canStopDaemon && route.daemonGeneration === gen) {
          const sent = this.hooks.sendDaemon(
            { type: KVM_MSG.STOP, viewerId: route.serverViewerId },
            gen,
          );
          if (!sent && this.hooks.daemonAvailable() && this.hooks.daemonGeneration() === gen) {
            this.pendingDaemonStops.add({
              serverViewerId: route.serverViewerId,
              clientViewerId: route.clientViewerId,
              socket: route.socket,
              daemonGeneration: gen,
            });
          }
        }
      }
    }
    this.flushPendingDaemonStops();
  }

  async revalidateUser(userId?: string): Promise<void> {
    const startGlobalEpoch = this.globalEpoch;
    const startDaemonGeneration = this.currentDaemonGeneration;
    const targetsByUser = new Map<string, Array<{
      route: KvmViewerRoute;
      entrySocketEpoch: number;
      entryGlobalEpoch: number;
      entryUserRevokeEpoch: number;
      entryDaemonGeneration: number;
    }>>();

    for (const route of this.viewersByServerId.values()) {
      if (userId && route.userId !== userId) continue;
      let list = targetsByUser.get(route.userId);
      if (!list) {
        list = [];
        targetsByUser.set(route.userId, list);
      }
      list.push({
        route,
        entrySocketEpoch: this.getSocketEpoch(route.socket),
        entryGlobalEpoch: route.globalEpoch,
        entryUserRevokeEpoch: route.userRevokeEpoch,
        entryDaemonGeneration: route.daemonGeneration,
      });
    }

    if (targetsByUser.size === 0) {
      if (userId) {
        const revalSeq = ++this.nextRevalidateSeq;
        this.latestRevalidateSeqByUser.set(userId, revalSeq);
        const startRevokeEpoch = this.getUserRevokeEpoch(userId);
        const outcome = await this.evaluateDirectOperatorAccess(userId, KVM_MSG.START);
        if (this.latestRevalidateSeqByUser.get(userId) !== revalSeq) return;
        if (this.globalEpoch !== startGlobalEpoch || this.currentDaemonGeneration !== startDaemonGeneration) return;
        if (this.getUserRevokeEpoch(userId) !== startRevokeEpoch) return;
        if (!outcome.allowed) {
          this.bumpUserRevokeEpoch(userId);
        }
      }
      return;
    }

    const checks = new Map<string, {
      revalSeq: number;
      startRevokeEpoch: number;
      promise: Promise<KvmAdmissionOutcome>;
    }>();
    for (const uid of targetsByUser.keys()) {
      const revalSeq = ++this.nextRevalidateSeq;
      this.latestRevalidateSeqByUser.set(uid, revalSeq);
      checks.set(uid, {
        revalSeq,
        startRevokeEpoch: this.getUserRevokeEpoch(uid),
        promise: this.evaluateDirectOperatorAccess(uid, KVM_MSG.START),
      });
    }

    for (const [uid, items] of targetsByUser) {
      const check = checks.get(uid)!;
      const outcome = await check.promise;
      if (this.latestRevalidateSeqByUser.get(uid) !== check.revalSeq) continue;
      if (this.globalEpoch !== startGlobalEpoch || this.currentDaemonGeneration !== startDaemonGeneration) continue;
      if (this.getUserRevokeEpoch(uid) !== check.startRevokeEpoch) continue;

      if (!outcome.allowed) {
        this.bumpUserRevokeEpoch(uid);
        for (const item of items) {
          const { route } = item;
          if (!this.isSocketInvalidated(route.socket, item.entrySocketEpoch)) {
            this.socketAuthCache.get(route.socket)?.delete(uid);
          }
          if (route.daemonGeneration !== item.entryDaemonGeneration
            || route.daemonGeneration !== this.currentDaemonGeneration
            || route.globalEpoch !== item.entryGlobalEpoch
            || route.userRevokeEpoch !== item.entryUserRevokeEpoch) {
            continue;
          }
          const activeByServer = this.viewersByServerId.get(route.serverViewerId);
          const activeBySocket = this.viewersBySocket.get(route.socket)?.get(route.clientViewerId);
          if (activeByServer !== route || activeBySocket !== route) continue;
          this.revokeViewerRoute(route, outcome.code);
        }
      } else {
        for (const item of items) {
          const { route } = item;
          if (this.isSocketInvalidated(route.socket, item.entrySocketEpoch)) continue;
          if (route.daemonGeneration !== item.entryDaemonGeneration
            || route.daemonGeneration !== this.currentDaemonGeneration
            || route.globalEpoch !== item.entryGlobalEpoch
            || route.userRevokeEpoch !== item.entryUserRevokeEpoch) {
            continue;
          }
          const activeByServer = this.viewersByServerId.get(route.serverViewerId);
          const activeBySocket = this.viewersBySocket.get(route.socket)?.get(route.clientViewerId);
          if (activeByServer !== route || activeBySocket !== route) continue;
          route.lastAuthorizedAt = Date.now();
          this.setSocketAuthTime(
            route.socket,
            uid,
            route.lastAuthorizedAt,
            item.entryDaemonGeneration,
            startGlobalEpoch,
            check.startRevokeEpoch,
          );
        }
      }
    }
  }

  async dispatchHttpRequest(
    message: KvmMsdRequestMessage | KvmAtxRequestMessage,
    expectedGeneration: number,
    timeoutMs?: number,
  ): Promise<KvmMsdResponseMessage | KvmAtxResponseMessage | null> {
    if (!this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsKvm()
      || this.hooks.daemonGeneration() !== expectedGeneration) {
      return null;
    }
    if (!hasKvmMessageCapability(this.effectiveCapabilities(), message)) {
      return {
        type: message.type,
        action: message.action,
        ok: false,
        error: KVM_ERROR.KVM_UNAVAILABLE,
        message: 'required KVM capability unavailable',
      } as KvmMsdResponseMessage | KvmAtxResponseMessage;
    }
    if (this.pendingHttpRequests.size >= KVM_LIMITS.MAX_PENDING_HTTP_REQUESTS) {
      return {
        type: message.type,
        action: message.action,
        ok: false,
        error: KVM_ERROR.RATE_LIMITED,
        message: 'too many pending KVM requests',
      } as KvmMsdResponseMessage | KvmAtxResponseMessage;
    }

    const defaultTimeout = isLongRunningKvmMessage(message)
      ? KVM_LIMITS.MSD_REMOTE_PULL_TIMEOUT_MS
      : KVM_LIMITS.HTTP_RPC_TIMEOUT_MS;
    const requestedTimeout = timeoutMs ?? defaultTimeout;
    const boundedTimeout = Math.max(
      1_000,
      Math.min(requestedTimeout, KVM_LIMITS.MSD_REMOTE_PULL_TIMEOUT_MS),
    );
    const serverRequestId = `kvm_http_${randomBytes(12).toString('hex')}`;

    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pendingHttpRequests.get(serverRequestId);
        if (entry?.timer === timer) {
          this.pendingHttpRequests.delete(serverRequestId);
        }
        resolve(null);
      }, boundedTimeout);
      timer.unref?.();
      this.pendingHttpRequests.set(serverRequestId, {
        daemonGeneration: expectedGeneration,
        resolve: (res) => resolve((res as KvmMsdResponseMessage | KvmAtxResponseMessage | null) ?? null),
        timer,
      });

      const sent = this.hooks.sendDaemon(
        { ...message, requestId: serverRequestId },
        expectedGeneration,
      );
      if (!sent) {
        const entry = this.pendingHttpRequests.get(serverRequestId);
        if (entry) {
          this.pendingHttpRequests.delete(serverRequestId);
          clearTimeout(entry.timer);
        }
        resolve(null);
      }
    });
  }

  handleDaemon(rawMsg: Record<string, unknown>, generation: number): boolean {
    if (!isKvmNamespaceType(rawMsg.type)) return false;
    if (generation !== this.currentDaemonGeneration) return true;

    const validated = validateKvmOutboundMessage(rawMsg);
    if (!validated.ok) {
      logger.warn(
        { serverId: this.hooks.serverId(), type: rawMsg.type, error: validated.error },
        'Dropped malformed outbound KVM frame from controlled node',
      );
      return true;
    }

    const msg = validated.value;
    const reqId = 'requestId' in msg && typeof msg.requestId === 'string' ? msg.requestId : undefined;
    if (reqId) {
      const httpPending = this.pendingHttpRequests.get(reqId);
      if (httpPending && httpPending.daemonGeneration === generation) {
        this.pendingHttpRequests.delete(reqId);
        clearTimeout(httpPending.timer);
        const { requestId: _dropped, ...withoutReq } = msg as KvmOutboundMessage & { requestId?: string };
        httpPending.resolve(withoutReq as KvmOutboundMessage);
        return true;
      }
    }

    if (msg.type === KVM_MSG.STATE) {
      this.handleDaemonState(msg, reqId);
      return true;
    }
    if (msg.type === KVM_MSG.FRAME) {
      this.handleDaemonFrame(msg);
      return true;
    }

    if (reqId) {
      const wsPending = this.consumePendingWsRequest(reqId, generation);
      if (wsPending) {
        const reply: Record<string, unknown> = {
          ...(msg as unknown as Record<string, unknown>),
          ...(wsPending.clientRequestId ? { requestId: wsPending.clientRequestId } : {}),
        };
        if (!wsPending.clientRequestId) delete reply.requestId;
        this.hooks.sendBrowser(wsPending.socket, reply);
      }
      return true;
    }

    // Broadcast unsolicited MSD / ATX updates only to active authorized viewers.
    if (msg.type !== KVM_MSG.HID) {
      for (const socket of this.viewersBySocket.keys()) {
        this.hooks.sendBrowser(socket, msg as unknown as Record<string, unknown>);
      }
    }
    return true;
  }

  handleBrowser(
    socket: WebSocket,
    userId: string,
    rawMsg: Record<string, unknown>,
  ): Promise<void> {
    if (this.droppedSockets.has(socket)) {
      return Promise.resolve();
    }
    const arrivalSeq = ++this.nextControlSeq;
    const entrySocketEpoch = this.getSocketEpoch(socket);
    const entryGlobalEpoch = this.globalEpoch;
    const entryDaemonGeneration = this.hooks.daemonGeneration();
    const entryUserRevokeEpoch = this.getUserRevokeEpoch(userId);

    if (rawMsg.type === KVM_MSG.START && typeof rawMsg.viewerId === 'string') {
      let startMap = this.latestStartSeqBySocketViewer.get(socket);
      if (!startMap) {
        startMap = new Map();
        this.latestStartSeqBySocketViewer.set(socket, startMap);
      }
      startMap.set(rawMsg.viewerId, arrivalSeq);
    } else if (rawMsg.type === KVM_MSG.STOP && typeof rawMsg.viewerId === 'string') {
      let stopMap = this.latestStopSeqBySocketViewer.get(socket);
      if (!stopMap) {
        stopMap = new Map();
        this.latestStopSeqBySocketViewer.set(socket, stopMap);
      }
      stopMap.set(rawMsg.viewerId, arrivalSeq);
    }

    const prev = this.socketLanes.get(socket) ?? Promise.resolve();
    const next = prev
      .then(() => this.processBrowserMessage(socket, userId, rawMsg, {
        arrivalSeq,
        entrySocketEpoch,
        entryGlobalEpoch,
        entryDaemonGeneration,
        entryUserRevokeEpoch,
      }))
      .catch((err) => {
        logger.warn({ err, serverId: this.hooks.serverId() }, 'KVM browser command processing failed');
      });
    this.socketLanes.set(socket, next);
    return next;
  }

  private async processBrowserMessage(
    socket: WebSocket,
    userId: string,
    rawMsg: Record<string, unknown>,
    ctx: {
      arrivalSeq: number;
      entrySocketEpoch: number;
      entryGlobalEpoch: number;
      entryDaemonGeneration: number;
      entryUserRevokeEpoch: number;
    },
  ): Promise<void> {
    if (this.isSocketInvalidated(socket, ctx.entrySocketEpoch)) return;

    const rawType = typeof rawMsg.type === 'string' ? rawMsg.type : '';
    const clientRequestId = typeof rawMsg.requestId === 'string' ? rawMsg.requestId : undefined;

    if (this.hooks.isShareScopedSocket?.(socket)) {
      this.sendActionError(socket, rawType, KVM_ERROR.TARGET_FORBIDDEN, 'KVM access is forbidden on session share sockets', clientRequestId);
      return;
    }

    const validated = validateKvmInboundMessage(rawMsg);
    if (!validated.ok) {
      this.sendActionError(socket, rawType, KVM_ERROR.INVALID_REQUEST, `Invalid KVM message: ${validated.error}`, clientRequestId);
      return;
    }

    const msg = validated.value;
    if (msg.type !== KVM_MSG.STOP) {
      this.flushPendingDaemonStops();
    }
    if (msg.type === KVM_MSG.STOP) {
      const socketViewers = this.viewersBySocket.get(socket);
      const route = socketViewers?.get(msg.viewerId);
      if (!route) {
        const retryStopEntry = this.findPendingDaemonStop(socket, msg.viewerId, ctx.entryDaemonGeneration);
        if (retryStopEntry) {
          if (this.globalEpoch !== ctx.entryGlobalEpoch
            || !this.hooks.daemonAvailable()
            || this.hooks.daemonGeneration() !== retryStopEntry.daemonGeneration) {
            if (this.hooks.daemonGeneration() !== retryStopEntry.daemonGeneration || this.globalEpoch !== ctx.entryGlobalEpoch) {
              this.pendingDaemonStops.delete(retryStopEntry);
            }
            this.sendStateError(socket, KVM_STREAM_STATE.STOPPED, KVM_ERROR.OFFLINE, 'controlled node is offline', msg.requestId);
            return;
          }
          const serverRequestId = msg.requestId
            ? this.trackPendingWsRequest(socket, userId, msg, msg.viewerId, retryStopEntry.daemonGeneration)
            : undefined;
          const sent = this.hooks.sendDaemon(
            {
              type: KVM_MSG.STOP,
              viewerId: retryStopEntry.serverViewerId,
              ...(serverRequestId ? { requestId: serverRequestId } : {}),
            },
            retryStopEntry.daemonGeneration,
          );
          if (!sent) {
            if (serverRequestId) this.pendingWsRequests.delete(serverRequestId);
            this.sendStateError(socket, KVM_STREAM_STATE.STOPPED, KVM_ERROR.OFFLINE, 'failed to forward kvm.stop', msg.requestId);
            return;
          }
          this.pendingDaemonStops.delete(retryStopEntry);
          this.flushPendingDaemonStops();
          if (!serverRequestId) {
            this.sendCleanStoppedState(socket, msg.requestId);
          }
          return;
        }
        this.flushPendingDaemonStops();
        const cancelledStartSeq = this.cancelledPendingStarts.get(socket)?.get(msg.viewerId);
        if (cancelledStartSeq !== undefined && cancelledStartSeq < ctx.arrivalSeq) {
          this.cancelledPendingStarts.get(socket)?.delete(msg.viewerId);
          this.sendStateError(
            socket,
            KVM_STREAM_STATE.STOPPED,
            KVM_ERROR.INVALID_REQUEST,
            'KVM stream cancelled before start completed',
            msg.requestId,
          );
          return;
        }
        if (this.globalEpoch !== ctx.entryGlobalEpoch || this.hooks.daemonGeneration() !== ctx.entryDaemonGeneration) {
          this.sendStateError(socket, KVM_STREAM_STATE.STOPPED, KVM_ERROR.OFFLINE, 'controlled node is offline', msg.requestId);
          return;
        }
        this.sendStateError(
          socket,
          KVM_STREAM_STATE.STOPPED,
          KVM_ERROR.INVALID_REQUEST,
          'unknown KVM viewerId',
          msg.requestId,
        );
        return;
      }
      this.deleteViewerRoute(route);
      if (this.globalEpoch !== ctx.entryGlobalEpoch
        || !this.hooks.daemonAvailable()
        || this.hooks.daemonGeneration() !== route.daemonGeneration) {
        this.sendStateError(socket, KVM_STREAM_STATE.STOPPED, KVM_ERROR.OFFLINE, 'controlled node is offline', msg.requestId);
        return;
      }
      // STOP cleanup must never be blocked by pendingWsRequests capacity:
      // 1) no msg.requestId -> forward without requestId, never emit RATE_LIMITED;
      // 2) msg.requestId + slot available -> forward with serverRequestId;
      // 3) msg.requestId + table full -> forward without requestId and report clean STOPPED (never RATE_LIMITED).
      const generation = route.daemonGeneration;
      const serverRequestId = msg.requestId
        ? this.trackPendingWsRequest(socket, userId, msg, msg.viewerId, generation)
        : undefined;
      const sent = this.hooks.sendDaemon(
        {
          type: KVM_MSG.STOP,
          viewerId: route.serverViewerId,
          ...(serverRequestId ? { requestId: serverRequestId } : {}),
        },
        generation,
      );
      if (!sent) {
        if (serverRequestId) this.pendingWsRequests.delete(serverRequestId);
        if (this.hooks.daemonAvailable() && this.hooks.daemonGeneration() === generation) {
          this.pendingDaemonStops.add({
            serverViewerId: route.serverViewerId,
            clientViewerId: route.clientViewerId,
            socket,
            daemonGeneration: generation,
          });
        }
        this.sendStateError(socket, KVM_STREAM_STATE.STOPPED, KVM_ERROR.OFFLINE, 'failed to forward kvm.stop', msg.requestId);
      } else {
        this.flushPendingDaemonStops();
        if (!serverRequestId) {
          this.sendCleanStoppedState(socket, msg.requestId);
        }
      }
      return;
    }

    if (this.globalEpoch !== ctx.entryGlobalEpoch
      || !this.hooks.daemonAvailable()
      || this.hooks.daemonGeneration() !== ctx.entryDaemonGeneration) {
      this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, 'controlled node is offline', msg.requestId);
      return;
    }
    if (this.getUserRevokeEpoch(userId) !== ctx.entryUserRevokeEpoch) {
      this.sendActionError(socket, msg.type, KVM_ERROR.AUTHORITY_REVOKED, 'KVM access revoked', msg.requestId);
      return;
    }
    if (!this.hooks.daemonSupportsKvm() || !hasKvmMessageCapability(this.effectiveCapabilities(), msg)) {
      if (msg.type === KVM_MSG.START && (this.lastState?.diagnostics || this.lastState?.backend)) {
        const summaryPayload = { type: msg.type, codec: msg.codec ?? null, fps: msg.fps ?? null };
        const gateDecision = await this.evaluateGatedAction(
          userId,
          msg.type,
          describeActionPayload(JSON.stringify(summaryPayload)),
        );
        if (this.isSocketInvalidated(socket, ctx.entrySocketEpoch)) return;
        if (this.getUserRevokeEpoch(userId) !== ctx.entryUserRevokeEpoch) {
          this.sendActionError(socket, msg.type, KVM_ERROR.AUTHORITY_REVOKED, 'KVM access revoked', msg.requestId);
          return;
        }
        if (!gateDecision.allowed) {
          this.audit('kvm.action_denied', { userId, type: msg.type, code: gateDecision.code });
          this.sendActionError(socket, msg.type, gateDecision.code, 'KVM access denied', msg.requestId);
          return;
        }
        this.sendStateError(
          socket,
          KVM_STREAM_STATE.UNAVAILABLE,
          KVM_ERROR.KVM_UNAVAILABLE,
          this.lastState.message ?? 'required KVM capability is not advertised by controlled node',
          msg.requestId,
          this.lastState.backend,
          this.lastState.diagnostics,
        );
        return;
      }
      this.sendActionError(
        socket,
        msg.type,
        KVM_ERROR.KVM_UNAVAILABLE,
        'required KVM capability is not advertised by controlled node',
        msg.requestId,
      );
      return;
    }

    const now = Date.now();
    const activeViewer = this.findActiveViewerForSocket(socket, userId);
    const generation = ctx.entryDaemonGeneration;

    if (msg.type === KVM_MSG.HID) {
      if (this.getDaemonBufferedBytes() >= this.daemonBackpressureLimitBytes()) {
        this.sendActionError(socket, msg.type, KVM_ERROR.KVM_UNAVAILABLE, 'controlled node outbound buffer is congested', msg.requestId);
        return;
      }
      const cachedAuthAt = this.getSocketAuthTime(
        socket,
        userId,
        generation,
        ctx.entryGlobalEpoch,
        ctx.entryUserRevokeEpoch,
      ) ?? (
        activeViewer
        && activeViewer.daemonGeneration === generation
        && activeViewer.globalEpoch === ctx.entryGlobalEpoch
        && activeViewer.userRevokeEpoch === ctx.entryUserRevokeEpoch
          ? activeViewer.lastAuthorizedAt
          : 0
      );
      if ((now - cachedAuthAt) >= HID_AUTH_RECHECK_INTERVAL_MS) {
        const outcome = await this.evaluateDirectOperatorAccessCoalesced(
          userId,
          msg.type,
          generation,
          ctx.entryGlobalEpoch,
          ctx.entryUserRevokeEpoch,
        );
        if (this.isSocketInvalidated(socket, ctx.entrySocketEpoch)) return;
        if (this.globalEpoch !== ctx.entryGlobalEpoch || this.hooks.daemonGeneration() !== generation) {
          this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, 'controlled node state changed during authorization', msg.requestId);
          return;
        }
        if (this.getUserRevokeEpoch(userId) !== ctx.entryUserRevokeEpoch || !outcome.allowed) {
          const code = !outcome.allowed ? outcome.code : KVM_ERROR.AUTHORITY_REVOKED;
          if (activeViewer) this.revokeViewerRoute(activeViewer, code);
          this.sendActionError(socket, msg.type, code, 'KVM HID access denied', msg.requestId);
          return;
        }
        const refreshedAt = Date.now();
        if (activeViewer && activeViewer.daemonGeneration === generation) {
          activeViewer.lastAuthorizedAt = refreshedAt;
        }
        this.setSocketAuthTime(socket, userId, refreshedAt, generation, ctx.entryGlobalEpoch, ctx.entryUserRevokeEpoch);
      }
      if (this.isSocketInvalidated(socket, ctx.entrySocketEpoch)) return;
      if (this.globalEpoch !== ctx.entryGlobalEpoch
        || !this.hooks.daemonAvailable()
        || this.hooks.daemonGeneration() !== generation) {
        this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, 'controlled node disconnected', msg.requestId);
        return;
      }
      if (this.getUserRevokeEpoch(userId) !== ctx.entryUserRevokeEpoch) {
        this.sendActionError(socket, msg.type, KVM_ERROR.AUTHORITY_REVOKED, 'KVM access revoked', msg.requestId);
        return;
      }
      if (!this.hooks.daemonSupportsKvm() || !hasKvmMessageCapability(this.effectiveCapabilities(), msg)) {
        this.sendActionError(socket, msg.type, KVM_ERROR.KVM_UNAVAILABLE, 'required KVM capability unavailable', msg.requestId);
        return;
      }
      const serverRequestId = this.trackPendingWsRequest(socket, userId, msg, undefined, generation);
      if (msg.requestId && !serverRequestId) {
        this.sendActionError(socket, msg.type, KVM_ERROR.RATE_LIMITED, 'too many pending KVM requests', msg.requestId);
        return;
      }
      const sent = this.hooks.sendDaemon(
        {
          ...(msg as unknown as Record<string, unknown>),
          ...(serverRequestId ? { requestId: serverRequestId } : {}),
        },
        generation,
      );
      if (!sent) {
        if (serverRequestId) this.pendingWsRequests.delete(serverRequestId);
        this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, 'failed to forward kvm.hid', msg.requestId);
      }
      return;
    }

    // START, MSD, and ATX always pass through full gateMachineAction (rate limit + audit).
    if (msg.type === KVM_MSG.START) {
      const existing = this.viewersBySocket.get(socket)?.get(msg.viewerId);
      if (!existing && this.viewersByServerId.size >= KVM_LIMITS.MAX_CONCURRENT_VIEWERS) {
        this.sendStateError(
          socket,
          KVM_STREAM_STATE.ERROR,
          KVM_ERROR.KVM_UNAVAILABLE,
          'maximum concurrent KVM viewers reached',
          msg.requestId,
        );
        return;
      }
    }

    const summaryPayload = msg.type === KVM_MSG.START
      ? { type: msg.type, codec: msg.codec ?? null, fps: msg.fps ?? null }
      : msg.type === KVM_MSG.MSD
        ? { type: msg.type, action: msg.action, mode: msg.mode ?? null, hasImage: Boolean(msg.image), hasUrl: Boolean(msg.url) }
        : { type: msg.type, action: msg.action };

    const gateDecision = await this.evaluateGatedAction(
      userId,
      msg.type,
      describeActionPayload(JSON.stringify(summaryPayload)),
    );
    if (this.isSocketInvalidated(socket, ctx.entrySocketEpoch)) return;
    if (this.getUserRevokeEpoch(userId) !== ctx.entryUserRevokeEpoch) {
      this.sendActionError(socket, msg.type, KVM_ERROR.AUTHORITY_REVOKED, 'KVM access revoked', msg.requestId);
      return;
    }
    if (!gateDecision.allowed) {
      this.audit('kvm.action_denied', { userId, type: msg.type, code: gateDecision.code });
      this.sendActionError(socket, msg.type, gateDecision.code, 'KVM access denied', msg.requestId);
      return;
    }

    if (this.globalEpoch !== ctx.entryGlobalEpoch
      || !this.hooks.daemonAvailable()
      || this.hooks.daemonGeneration() !== generation) {
      this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, 'controlled node disconnected during authorization', msg.requestId);
      return;
    }

    if (!this.hooks.daemonSupportsKvm() || !hasKvmMessageCapability(this.effectiveCapabilities(), msg)) {
      if (msg.type === KVM_MSG.START && (this.lastState?.diagnostics || this.lastState?.backend)) {
        this.sendStateError(
          socket,
          KVM_STREAM_STATE.UNAVAILABLE,
          KVM_ERROR.KVM_UNAVAILABLE,
          this.lastState.message ?? 'required KVM capability unavailable',
          msg.requestId,
          this.lastState.backend,
          this.lastState.diagnostics,
        );
        return;
      }
      this.sendActionError(socket, msg.type, KVM_ERROR.KVM_UNAVAILABLE, 'required KVM capability unavailable', msg.requestId);
      return;
    }

    if (msg.type === KVM_MSG.START) {
      const latestStopSeq = this.latestStopSeqBySocketViewer.get(socket)?.get(msg.viewerId) ?? 0;
      if (latestStopSeq > ctx.arrivalSeq) {
        let cancelMap = this.cancelledPendingStarts.get(socket);
        if (!cancelMap) {
          cancelMap = new Map();
          this.cancelledPendingStarts.set(socket, cancelMap);
        }
        cancelMap.set(msg.viewerId, ctx.arrivalSeq);
        this.sendStateError(
          socket,
          KVM_STREAM_STATE.STOPPED,
          KVM_ERROR.INVALID_REQUEST,
          'KVM start superseded by stop',
          msg.requestId,
        );
        return;
      }

      let socketMap = this.viewersBySocket.get(socket);
      let existingRoute = socketMap?.get(msg.viewerId);
      if (!existingRoute && this.viewersByServerId.size >= KVM_LIMITS.MAX_CONCURRENT_VIEWERS) {
        this.sendStateError(
          socket,
          KVM_STREAM_STATE.ERROR,
          KVM_ERROR.KVM_UNAVAILABLE,
          'maximum concurrent KVM viewers reached',
          msg.requestId,
        );
        return;
      }

      // Reserve requestId BEFORE mutating/inserting route so capacity exhaustion never orphans an existing viewer.
      const serverRequestId = this.trackPendingWsRequest(socket, userId, msg, msg.viewerId, generation);
      if (msg.requestId && !serverRequestId) {
        this.sendStateError(socket, KVM_STREAM_STATE.ERROR, KVM_ERROR.RATE_LIMITED, 'too many pending KVM requests', msg.requestId);
        return;
      }

      const isNewRoute = !existingRoute;
      const priorSnapshot = existingRoute
        ? {
            daemonGeneration: existingRoute.daemonGeneration,
            globalEpoch: existingRoute.globalEpoch,
            userRevokeEpoch: existingRoute.userRevokeEpoch,
            awaitingKeyframe: existingRoute.awaitingKeyframe,
            lastAuthorizedAt: existingRoute.lastAuthorizedAt,
          }
        : null;

      let route: KvmViewerRoute;
      if (!existingRoute) {
        const serverViewerId = `kvmv_${randomBytes(10).toString('hex')}`;
        route = {
          serverViewerId,
          clientViewerId: msg.viewerId,
          userId,
          socket,
          daemonGeneration: generation,
          globalEpoch: ctx.entryGlobalEpoch,
          userRevokeEpoch: ctx.entryUserRevokeEpoch,
          awaitingKeyframe: true,
          lastAuthorizedAt: Date.now(),
        };
        if (!socketMap) {
          socketMap = new Map();
          this.viewersBySocket.set(socket, socketMap);
        }
        socketMap.set(msg.viewerId, route);
        this.viewersByServerId.set(serverViewerId, route);
      } else {
        route = existingRoute;
        route.daemonGeneration = generation;
        route.globalEpoch = ctx.entryGlobalEpoch;
        route.userRevokeEpoch = ctx.entryUserRevokeEpoch;
        route.awaitingKeyframe = true;
        route.lastAuthorizedAt = Date.now();
      }

      const sent = this.hooks.sendDaemon(
        {
          ...(msg as unknown as Record<string, unknown>),
          viewerId: route.serverViewerId,
          ...(serverRequestId ? { requestId: serverRequestId } : {}),
        },
        generation,
      );
      if (!sent) {
        if (serverRequestId) this.pendingWsRequests.delete(serverRequestId);
        if (isNewRoute) {
          this.deleteViewerRoute(route);
        } else if (priorSnapshot) {
          route.daemonGeneration = priorSnapshot.daemonGeneration;
          route.globalEpoch = priorSnapshot.globalEpoch;
          route.userRevokeEpoch = priorSnapshot.userRevokeEpoch;
          route.awaitingKeyframe = priorSnapshot.awaitingKeyframe;
          route.lastAuthorizedAt = priorSnapshot.lastAuthorizedAt;
        }
        this.sendStateError(socket, KVM_STREAM_STATE.ERROR, KVM_ERROR.OFFLINE, 'failed to forward kvm.start', msg.requestId);
        return;
      }
      this.setSocketAuthTime(socket, userId, route.lastAuthorizedAt, generation, ctx.entryGlobalEpoch, ctx.entryUserRevokeEpoch);
      return;
    }

    // MSD / ATX
    const serverRequestId = this.trackPendingWsRequest(socket, userId, msg, undefined, generation);
    if (msg.requestId && !serverRequestId) {
      this.sendActionError(socket, msg.type, KVM_ERROR.RATE_LIMITED, 'too many pending KVM requests', msg.requestId);
      return;
    }
    const sent = this.hooks.sendDaemon(
      {
        ...(msg as unknown as Record<string, unknown>),
        ...(serverRequestId ? { requestId: serverRequestId } : {}),
      },
      generation,
    );
    if (!sent) {
      if (serverRequestId) this.pendingWsRequests.delete(serverRequestId);
      this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, `failed to forward ${msg.type}`, msg.requestId);
    }
  }

  private handleDaemonState(msg: KvmStateMessage, reqId?: string): void {
    this.flushPendingDaemonStops();
    const cleanState: KvmStateMessage = { ...msg };
    delete cleanState.requestId;
    this.lastState = cleanState;
    this.liveCapabilities = [...cleanState.capabilities];

    let targetSocket: WebSocket | null = null;
    if (reqId) {
      const wsPending = this.consumePendingWsRequest(reqId, this.currentDaemonGeneration);
      if (wsPending) {
        targetSocket = wsPending.socket;
        const targeted: KvmStateMessage = {
          ...cleanState,
          ...(wsPending.clientRequestId ? { requestId: wsPending.clientRequestId } : {}),
        };
        this.hooks.sendBrowser(wsPending.socket, targeted as unknown as Record<string, unknown>);
      }
    }

    for (const socket of this.viewersBySocket.keys()) {
      if (socket === targetSocket) continue;
      this.hooks.sendBrowser(socket, cleanState as unknown as Record<string, unknown>);
    }
  }

  private handleDaemonFrame(msg: KvmFrameMessage): void {
    if (msg.viewerId) {
      const route = this.viewersByServerId.get(msg.viewerId);
      if (!route || route.daemonGeneration !== this.currentDaemonGeneration) {
        return;
      }
      this.deliverFrameToViewer(route, {
        ...msg,
        viewerId: route.clientViewerId,
      });
      return;
    }

    const deliveredSockets = new Set<WebSocket>();
    for (const route of this.viewersByServerId.values()) {
      if (route.daemonGeneration !== this.currentDaemonGeneration) continue;
      if (deliveredSockets.has(route.socket)) continue;
      if (this.deliverFrameToViewer(route, msg)) {
        deliveredSockets.add(route.socket);
      }
    }
  }

  private deliverFrameToViewer(route: KvmViewerRoute, msg: KvmFrameMessage): boolean {
    const buffered = this.getBrowserBufferedBytes(route.socket);
    const highWater = this.hooks.browserBackpressureLimitBytes
      ?? KVM_LIMITS.SERVER_BROWSER_BACKPRESSURE_HIGH_WATER_BYTES;
    const severeHighWater = this.hooks.browserSevereBackpressureLimitBytes
      ?? KVM_LIMITS.SERVER_BROWSER_SEVERE_BACKPRESSURE_BYTES;

    if (msg.mimeType === KVM_FRAME_MIME_TYPE.H264) {
      if (msg.keyframe === true) {
        if (buffered >= severeHighWater) {
          this.droppedFrames += 1;
          route.awaitingKeyframe = true;
          return false;
        }
        route.awaitingKeyframe = false;
      } else if (route.awaitingKeyframe || buffered >= highWater) {
        this.droppedFrames += 1;
        route.awaitingKeyframe = true;
        return false;
      }
    } else if (buffered >= highWater) {
      this.droppedFrames += 1;
      return false;
    }

    this.hooks.sendBrowser(route.socket, msg as unknown as Record<string, unknown>);
    return true;
  }

  private revokeViewerRoute(route: KvmViewerRoute, reason: KvmErrorCode): void {
    this.deleteViewerRoute(route);
    if (this.hooks.daemonAvailable() && route.daemonGeneration === this.currentDaemonGeneration) {
      const sent = this.hooks.sendDaemon(
        { type: KVM_MSG.STOP, viewerId: route.serverViewerId },
        this.currentDaemonGeneration,
      );
      if (!sent && this.hooks.daemonAvailable() && this.hooks.daemonGeneration() === this.currentDaemonGeneration) {
        this.pendingDaemonStops.add({
          serverViewerId: route.serverViewerId,
          clientViewerId: route.clientViewerId,
          socket: route.socket,
          daemonGeneration: this.currentDaemonGeneration,
        });
      }
    }
    this.sendStateError(
      route.socket,
      KVM_STREAM_STATE.STOPPED,
      reason,
      'KVM access revoked',
    );
  }

  private deleteViewerRoute(route: KvmViewerRoute): void {
    if (this.viewersByServerId.get(route.serverViewerId) === route) {
      this.viewersByServerId.delete(route.serverViewerId);
    }
    const map = this.viewersBySocket.get(route.socket);
    if (map && map.get(route.clientViewerId) === route) {
      map.delete(route.clientViewerId);
      if (map.size === 0) this.viewersBySocket.delete(route.socket);
    }
  }

  private findPendingDaemonStop(
    socket: WebSocket,
    clientViewerId: string,
    daemonGeneration: number,
  ): PendingDaemonStop | null {
    for (const entry of this.pendingDaemonStops) {
      if (entry.socket === socket
        && entry.clientViewerId === clientViewerId
        && entry.daemonGeneration === daemonGeneration) {
        return entry;
      }
    }
    return null;
  }

  private flushPendingDaemonStops(): void {
    if (this.pendingDaemonStops.size === 0) return;
    const gen = this.currentDaemonGeneration;
    const available = this.hooks.daemonAvailable();
    for (const entry of [...this.pendingDaemonStops]) {
      if (entry.daemonGeneration !== gen) {
        this.pendingDaemonStops.delete(entry);
        continue;
      }
      if (!available) continue;
      const sent = this.hooks.sendDaemon(
        { type: KVM_MSG.STOP, viewerId: entry.serverViewerId },
        gen,
      );
      if (sent) {
        this.pendingDaemonStops.delete(entry);
      } else {
        break;
      }
    }
  }

  private sendCleanStoppedState(socket: WebSocket, requestId?: string): void {
    if (this.droppedSockets.has(socket)) return;
    const readyState = (socket as unknown as { readyState?: number }).readyState;
    if (typeof readyState === 'number' && readyState !== 1) return;
    const reply: KvmStateMessage = {
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STOPPED,
      capabilities: this.effectiveCapabilities(),
      ...(requestId ? { requestId } : {}),
    };
    this.hooks.sendBrowser(socket, reply as unknown as Record<string, unknown>);
  }

  private findActiveViewerForSocket(socket: WebSocket, userId: string): KvmViewerRoute | null {
    const map = this.viewersBySocket.get(socket);
    if (!map) return null;
    for (const route of map.values()) {
      if (route.userId === userId && route.daemonGeneration === this.currentDaemonGeneration) {
        return route;
      }
    }
    return null;
  }

  private trackPendingWsRequest(
    socket: WebSocket,
    userId: string,
    msg: { type: string; action?: string; requestId?: string },
    clientViewerId: string | undefined,
    daemonGeneration: number,
  ): string | undefined {
    if (!msg.requestId) return undefined;
    const now = Date.now();
    for (const [id, item] of this.pendingWsRequests) {
      if (now > item.expiresAt) {
        this.pendingWsRequests.delete(id);
      }
    }
    if (this.pendingWsRequests.size >= KVM_LIMITS.MAX_PENDING_WS_REQUESTS) {
      return undefined;
    }
    const ttlMs = isLongRunningKvmMessage(msg)
      ? KVM_LIMITS.MSD_REMOTE_PULL_TIMEOUT_MS
      : KVM_LIMITS.WS_RPC_TIMEOUT_MS;
    const serverRequestId = `kvm_ws_${randomBytes(10).toString('hex')}`;
    this.pendingWsRequests.set(serverRequestId, {
      socket,
      userId,
      msgType: msg.type,
      clientRequestId: msg.requestId,
      ...(clientViewerId ? { clientViewerId } : {}),
      daemonGeneration,
      createdAt: now,
      expiresAt: now + ttlMs,
    });
    return serverRequestId;
  }

  private consumePendingWsRequest(serverRequestId: string, generation: number): PendingWsRequest | null {
    const entry = this.pendingWsRequests.get(serverRequestId);
    if (!entry) return null;
    this.pendingWsRequests.delete(serverRequestId);
    if (entry.daemonGeneration !== generation || Date.now() > entry.expiresAt) return null;
    return entry;
  }

  private clearPendingWsRequests(error?: KvmErrorCode, message?: string): void {
    const entries = [...this.pendingWsRequests.values()];
    this.pendingWsRequests.clear();
    if (!error || !message) return;
    for (const entry of entries) {
      if (this.droppedSockets.has(entry.socket)) continue;
      if (entry.clientRequestId && (entry.msgType === KVM_MSG.MSD || entry.msgType === KVM_MSG.ATX)) {
        this.sendActionError(entry.socket, entry.msgType, error, message, entry.clientRequestId);
      }
    }
  }

  private evictStaleGenerationViewers(activeGeneration: number): void {
    const notifiedSockets = new Set<WebSocket>();
    for (const route of [...this.viewersByServerId.values()]) {
      if (route.daemonGeneration === activeGeneration) continue;
      this.deleteViewerRoute(route);
      if (!notifiedSockets.has(route.socket) && !this.droppedSockets.has(route.socket)) {
        notifiedSockets.add(route.socket);
        this.sendStateError(
          route.socket,
          KVM_STREAM_STATE.UNAVAILABLE,
          KVM_ERROR.OFFLINE,
          'controlled node connection replaced',
        );
      }
    }
  }

  private getSocketEpoch(socket: WebSocket): number {
    return this.socketEpochs.get(socket) ?? 0;
  }

  private isSocketInvalidated(socket: WebSocket, entrySocketEpoch: number): boolean {
    if (this.droppedSockets.has(socket)) return true;
    if (this.getSocketEpoch(socket) !== entrySocketEpoch) return true;
    const readyState = (socket as unknown as { readyState?: number }).readyState;
    return typeof readyState === 'number' && readyState !== 1;
  }

  private getUserRevokeEpoch(userId: string): number {
    return this.userRevokeEpochs.get(userId) ?? 0;
  }

  private bumpUserRevokeEpoch(userId: string): void {
    this.userRevokeEpochs.set(userId, this.getUserRevokeEpoch(userId) + 1);
    for (const key of this.inFlightDirectAuth.keys()) {
      if (key.startsWith(`${userId}:`)) {
        this.inFlightDirectAuth.delete(key);
      }
    }
  }

  private getSocketAuthTime(
    socket: WebSocket,
    userId: string,
    daemonGeneration: number,
    globalEpoch: number,
    userRevokeEpoch: number,
  ): number | undefined {
    const entry = this.socketAuthCache.get(socket)?.get(userId);
    if (!entry) return undefined;
    if (entry.daemonGeneration !== daemonGeneration
      || entry.globalEpoch !== globalEpoch
      || entry.userRevokeEpoch !== userRevokeEpoch) {
      return undefined;
    }
    return entry.ts;
  }

  private setSocketAuthTime(
    socket: WebSocket,
    userId: string,
    ts: number,
    daemonGeneration: number,
    globalEpoch: number,
    userRevokeEpoch: number,
  ): void {
    let map = this.socketAuthCache.get(socket);
    if (!map) {
      map = new Map();
      this.socketAuthCache.set(socket, map);
    }
    map.set(userId, { ts, daemonGeneration, globalEpoch, userRevokeEpoch });
  }

  private evaluateDirectOperatorAccessCoalesced(
    userId: string,
    msgType: string,
    daemonGeneration: number,
    globalEpoch: number,
    userRevokeEpoch: number,
  ): Promise<KvmAdmissionOutcome> {
    const key = `${userId}:${daemonGeneration}:${globalEpoch}:${userRevokeEpoch}`;
    const existing = this.inFlightDirectAuth.get(key);
    if (existing) return existing;
    const promise = this.evaluateDirectOperatorAccess(userId, msgType)
      .finally(() => {
        if (this.inFlightDirectAuth.get(key) === promise) {
          this.inFlightDirectAuth.delete(key);
        }
      });
    this.inFlightDirectAuth.set(key, promise);
    return promise;
  }

  private clearPendingHttpRequests(): void {
    for (const [id, entry] of this.pendingHttpRequests) {
      this.pendingHttpRequests.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
  }

  private async evaluateGatedAction(
    userId: string,
    msgType: string,
    payloadSummary: ReturnType<typeof describeActionPayload>,
  ): Promise<KvmAdmissionOutcome> {
    if (this.hooks.authorizeKvmAction) {
      return this.hooks.authorizeKvmAction(userId, msgType, payloadSummary, true);
    }
    const db = this.hooks.database();
    if (!db) {
      return { allowed: false, code: KVM_ERROR.TARGET_FORBIDDEN };
    }
    const gate = await gateMachineAction(db, {
      token: undefined,
      signingKey: '',
      authenticatedSourceServerId: '',
      sourceOwnerUserId: userId,
      targetServerId: this.hooks.serverId(),
      action: MACHINE_ACTION.GUI_INPUT,
      now: Date.now(),
      payload: payloadSummary,
    });
    if (gate.ok) return { allowed: true };
    if (gate.status === 429) return { allowed: false, code: KVM_ERROR.RATE_LIMITED };
    if (gate.reason === MACHINE_DENIAL_REASON.EXEC_DISABLED) {
      return { allowed: false, code: KVM_ERROR.EXEC_DISABLED };
    }
    return { allowed: false, code: KVM_ERROR.TARGET_FORBIDDEN };
  }

  private async evaluateDirectOperatorAccess(
    userId: string,
    msgType: string,
  ): Promise<KvmAdmissionOutcome> {
    if (this.hooks.authorizeKvmAction) {
      return this.hooks.authorizeKvmAction(userId, msgType, describeActionPayload(msgType), false);
    }
    const db = this.hooks.database();
    if (!db) {
      return { allowed: false, code: KVM_ERROR.TARGET_FORBIDDEN };
    }
    try {
      const access = await resolveControlledMachineOperatorAccess(
        db,
        userId,
        this.hooks.serverId(),
        Date.now(),
      );
      if (!access) {
        return { allowed: false, code: KVM_ERROR.TARGET_FORBIDDEN };
      }
      const decision = evaluateMachineAction(
        {
          accessRole: access.access_role,
          accessSource: access.access_source,
          execGranted: access.exec_granted === true,
          execEnabled: access.exec_enabled === true,
          participantTurn: false,
        },
        MACHINE_ACTION.GUI_INPUT,
      );
      if (decision.allowed) return { allowed: true };
      return {
        allowed: false,
        code: decision.reason === MACHINE_DENIAL_REASON.EXEC_DISABLED
          ? KVM_ERROR.EXEC_DISABLED
          : KVM_ERROR.TARGET_FORBIDDEN,
      };
    } catch {
      return { allowed: false, code: KVM_ERROR.TARGET_FORBIDDEN };
    }
  }

  private sendStateError(
    socket: WebSocket,
    state: typeof KVM_STREAM_STATE[keyof typeof KVM_STREAM_STATE],
    error: KvmErrorCode,
    message: string,
    requestId?: string,
    backend?: KvmStateMessage['backend'],
    diagnostics?: KvmStateMessage['diagnostics'],
  ): void {
    const reply: KvmStateMessage = {
      type: KVM_MSG.STATE,
      state,
      capabilities: this.effectiveCapabilities(),
      ...(backend ? { backend } : {}),
      error,
      message,
      ...(diagnostics ? { diagnostics } : {}),
      ...(requestId ? { requestId } : {}),
    };
    this.hooks.sendBrowser(socket, reply as unknown as Record<string, unknown>);
  }

  private sendActionError(
    socket: WebSocket,
    rawType: string,
    error: KvmErrorCode,
    message: string,
    requestId?: string,
  ): void {
    if (rawType === KVM_MSG.START || rawType === KVM_MSG.STOP || rawType === '') {
      this.sendStateError(
        socket,
        rawType === KVM_MSG.STOP ? KVM_STREAM_STATE.STOPPED : KVM_STREAM_STATE.UNAVAILABLE,
        error,
        message,
        requestId,
      );
      return;
    }
    if (rawType === KVM_MSG.HID) {
      const reply: KvmHidResponseMessage = {
        type: KVM_MSG.HID,
        ok: false,
        error,
        message,
        ...(requestId ? { requestId } : {}),
      };
      this.hooks.sendBrowser(socket, reply as unknown as Record<string, unknown>);
      return;
    }
    if (rawType === KVM_MSG.MSD) {
      const reply: KvmMsdResponseMessage = {
        type: KVM_MSG.MSD,
        ok: false,
        error,
        message,
        ...(requestId ? { requestId } : {}),
      };
      this.hooks.sendBrowser(socket, reply as unknown as Record<string, unknown>);
      return;
    }
    if (rawType === KVM_MSG.ATX) {
      const reply: KvmAtxResponseMessage = {
        type: KVM_MSG.ATX,
        ok: false,
        error,
        message,
        ...(requestId ? { requestId } : {}),
      };
      this.hooks.sendBrowser(socket, reply as unknown as Record<string, unknown>);
      return;
    }
    this.sendStateError(socket, KVM_STREAM_STATE.ERROR, error, message, requestId);
  }

  private getBrowserBufferedBytes(socket: WebSocket): number {
    return this.hooks.browserBufferedBytes ? this.hooks.browserBufferedBytes(socket) : 0;
  }

  private getDaemonBufferedBytes(): number {
    return this.hooks.daemonBufferedBytes ? this.hooks.daemonBufferedBytes() : 0;
  }

  private daemonBackpressureLimitBytes(): number {
    return this.hooks.daemonBackpressureLimitBytes
      ?? KVM_LIMITS.SERVER_DAEMON_BACKPRESSURE_HIGH_WATER_BYTES;
  }

  private audit(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
    this.hooks.audit?.(event, fields);
  }
}
