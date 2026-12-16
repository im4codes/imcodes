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
  KVM_CAPABILITY,
  KVM_ERROR,
  KVM_FRAME_MIME_TYPE,
  KVM_LIMITS,
  KVM_MSG,
  KVM_STREAM_STATE,
  isKvmNamespaceType,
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
  awaitingKeyframe: boolean;
  lastAuthorizedAt: number;
}

interface PendingWsRequest {
  socket: WebSocket;
  userId: string;
  clientRequestId?: string;
  clientViewerId?: string;
  daemonGeneration: number;
  createdAt: number;
}

interface PendingHttpRequest {
  daemonGeneration: number;
  resolve: (response: KvmOutboundMessage | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const HID_AUTH_RECHECK_INTERVAL_MS = 5_000;
const WS_PENDING_REQUEST_TTL_MS = 60_000;

export class KvmRouter {
  private readonly viewersByServerId = new Map<string, KvmViewerRoute>();
  private readonly viewersBySocket = new Map<WebSocket, Map<string, KvmViewerRoute>>();
  private readonly pendingWsRequests = new Map<string, PendingWsRequest>();
  private readonly pendingHttpRequests = new Map<string, PendingHttpRequest>();
  private currentDaemonGeneration = 0;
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

  setDaemonGeneration(generation: number): void {
    this.currentDaemonGeneration = generation;
    this.lastState = null;
    this.clearPendingHttpRequests();
    this.clearPendingWsRequests();
  }

  suspendDaemonGeneration(generation: number): void {
    if (this.currentDaemonGeneration !== generation) return;
    this.lastState = null;
    this.clearPendingHttpRequests();
    this.clearPendingWsRequests();
    const routes = [...this.viewersByServerId.values()];
    this.viewersByServerId.clear();
    this.viewersBySocket.clear();
    for (const route of routes) {
      this.sendStateError(
        route.socket,
        KVM_STREAM_STATE.UNAVAILABLE,
        KVM_ERROR.OFFLINE,
        'controlled node disconnected',
      );
    }
  }

  stopAll(reason: KvmErrorCode = KVM_ERROR.AUTHORITY_REVOKED): void {
    const routes = [...this.viewersByServerId.values()];
    this.viewersByServerId.clear();
    this.viewersBySocket.clear();
    this.clearPendingHttpRequests();
    this.clearPendingWsRequests();
    const canStopDaemon = this.hooks.daemonAvailable()
      && reason !== KVM_ERROR.OFFLINE;
    const gen = this.currentDaemonGeneration;
    for (const route of routes) {
      if (canStopDaemon && route.daemonGeneration === gen) {
        this.hooks.sendDaemon(
          { type: KVM_MSG.STOP, viewerId: route.serverViewerId },
          gen,
        );
      }
      this.sendStateError(
        route.socket,
        reason === KVM_ERROR.OFFLINE ? KVM_STREAM_STATE.UNAVAILABLE : KVM_STREAM_STATE.STOPPED,
        reason,
        'KVM session terminated',
      );
    }
  }

  dropSocket(socket: WebSocket): void {
    for (const [reqId, pending] of this.pendingWsRequests) {
      if (pending.socket === socket) {
        this.pendingWsRequests.delete(reqId);
      }
    }
    const socketViewers = this.viewersBySocket.get(socket);
    if (!socketViewers) return;
    this.viewersBySocket.delete(socket);
    const canStopDaemon = this.hooks.daemonAvailable();
    const gen = this.currentDaemonGeneration;
    for (const route of socketViewers.values()) {
      this.viewersByServerId.delete(route.serverViewerId);
      if (canStopDaemon && route.daemonGeneration === gen) {
        this.hooks.sendDaemon(
          { type: KVM_MSG.STOP, viewerId: route.serverViewerId },
          gen,
        );
      }
    }
  }

  async revalidateUser(userId?: string): Promise<void> {
    const targets = [...this.viewersByServerId.values()].filter(
      (route) => !userId || route.userId === userId,
    );
    if (targets.length === 0) return;

    const resultsByUser = new Map<string, KvmAdmissionOutcome>();
    for (const route of targets) {
      let outcome = resultsByUser.get(route.userId);
      if (!outcome) {
        outcome = await this.evaluateDirectOperatorAccess(route.userId, KVM_MSG.START);
        resultsByUser.set(route.userId, outcome);
      }
      if (!outcome.allowed) {
        this.revokeViewerRoute(route, outcome.code);
      } else {
        route.lastAuthorizedAt = Date.now();
      }
    }
  }

  async dispatchHttpRequest(
    message: KvmMsdRequestMessage | KvmAtxRequestMessage,
    expectedGeneration: number,
    timeoutMs: number = KVM_LIMITS.HTTP_RPC_TIMEOUT_MS,
  ): Promise<KvmMsdResponseMessage | KvmAtxResponseMessage | null> {
    if (!this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsKvm()
      || this.hooks.daemonGeneration() !== expectedGeneration) {
      return null;
    }
    const serverRequestId = `kvm_http_${randomBytes(12).toString('hex')}`;
    const boundedTimeout = Math.max(1_000, Math.min(timeoutMs, 120_000));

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

  async handleBrowser(
    socket: WebSocket,
    userId: string,
    rawMsg: Record<string, unknown>,
  ): Promise<void> {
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
    if (msg.type === KVM_MSG.STOP) {
      const socketViewers = this.viewersBySocket.get(socket);
      const route = socketViewers?.get(msg.viewerId);
      if (!route) {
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
      if (!this.hooks.daemonAvailable()) {
        this.sendStateError(socket, KVM_STREAM_STATE.STOPPED, KVM_ERROR.OFFLINE, 'controlled node is offline', msg.requestId);
        return;
      }
      const generation = this.hooks.daemonGeneration();
      const serverRequestId = this.trackPendingWsRequest(socket, userId, msg.requestId, msg.viewerId, generation);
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
        this.sendStateError(socket, KVM_STREAM_STATE.STOPPED, KVM_ERROR.OFFLINE, 'failed to forward kvm.stop', msg.requestId);
      }
      return;
    }

    if (!this.hooks.daemonAvailable()) {
      this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, 'controlled node is offline', msg.requestId);
      return;
    }
    if (!this.hooks.daemonSupportsKvm()) {
      this.sendActionError(
        socket,
        msg.type,
        KVM_ERROR.KVM_UNAVAILABLE,
        `controlled node does not advertise ${KVM_CAPABILITY.AIKVM}`,
        msg.requestId,
      );
      return;
    }

    const now = Date.now();
    const activeViewer = this.findActiveViewerForSocket(socket, userId);
    const generation = this.hooks.daemonGeneration();

    if (msg.type === KVM_MSG.HID) {
      if (this.getDaemonBufferedBytes() >= this.daemonBackpressureLimitBytes()) {
        this.sendActionError(socket, msg.type, KVM_ERROR.KVM_UNAVAILABLE, 'controlled node outbound buffer is congested', msg.requestId);
        return;
      }
      if (!activeViewer || (now - activeViewer.lastAuthorizedAt) >= HID_AUTH_RECHECK_INTERVAL_MS) {
        const outcome = await this.evaluateDirectOperatorAccess(userId, msg.type);
        if (!outcome.allowed) {
          if (activeViewer) this.revokeViewerRoute(activeViewer, outcome.code);
          this.sendActionError(socket, msg.type, outcome.code, 'KVM HID access denied', msg.requestId);
          return;
        }
        if (activeViewer) activeViewer.lastAuthorizedAt = Date.now();
      }
      if (!this.hooks.daemonAvailable() || this.hooks.daemonGeneration() !== generation) {
        this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, 'controlled node disconnected', msg.requestId);
        return;
      }
      const serverRequestId = this.trackPendingWsRequest(socket, userId, msg.requestId, undefined, generation);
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
    if (!gateDecision.allowed) {
      this.audit('kvm.action_denied', { userId, type: msg.type, code: gateDecision.code });
      this.sendActionError(socket, msg.type, gateDecision.code, 'KVM access denied', msg.requestId);
      return;
    }

    if (!this.hooks.daemonAvailable() || this.hooks.daemonGeneration() !== generation) {
      this.sendActionError(socket, msg.type, KVM_ERROR.OFFLINE, 'controlled node disconnected during authorization', msg.requestId);
      return;
    }

    if (msg.type === KVM_MSG.START) {
      let socketMap = this.viewersBySocket.get(socket);
      let route = socketMap?.get(msg.viewerId);
      if (!route) {
        const serverViewerId = `kvmv_${randomBytes(10).toString('hex')}`;
        route = {
          serverViewerId,
          clientViewerId: msg.viewerId,
          userId,
          socket,
          daemonGeneration: generation,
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
        route.daemonGeneration = generation;
        route.awaitingKeyframe = true;
        route.lastAuthorizedAt = Date.now();
      }
      const serverRequestId = this.trackPendingWsRequest(socket, userId, msg.requestId, msg.viewerId, generation);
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
        this.deleteViewerRoute(route);
        this.sendStateError(socket, KVM_STREAM_STATE.ERROR, KVM_ERROR.OFFLINE, 'failed to forward kvm.start', msg.requestId);
      }
      return;
    }

    // MSD / ATX
    const serverRequestId = this.trackPendingWsRequest(socket, userId, msg.requestId, undefined, generation);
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
    const cleanState: KvmStateMessage = { ...msg };
    delete cleanState.requestId;
    this.lastState = cleanState;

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
      this.hooks.sendDaemon(
        { type: KVM_MSG.STOP, viewerId: route.serverViewerId },
        this.currentDaemonGeneration,
      );
    }
    this.sendStateError(
      route.socket,
      KVM_STREAM_STATE.STOPPED,
      reason,
      'KVM access revoked',
    );
  }

  private deleteViewerRoute(route: KvmViewerRoute): void {
    this.viewersByServerId.delete(route.serverViewerId);
    const map = this.viewersBySocket.get(route.socket);
    if (map) {
      map.delete(route.clientViewerId);
      if (map.size === 0) this.viewersBySocket.delete(route.socket);
    }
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
    clientRequestId: string | undefined,
    clientViewerId: string | undefined,
    daemonGeneration: number,
  ): string | undefined {
    if (!clientRequestId) return undefined;
    const now = Date.now();
    for (const [id, item] of this.pendingWsRequests) {
      if (now - item.createdAt > WS_PENDING_REQUEST_TTL_MS) {
        this.pendingWsRequests.delete(id);
      }
    }
    const serverRequestId = `kvm_ws_${randomBytes(10).toString('hex')}`;
    this.pendingWsRequests.set(serverRequestId, {
      socket,
      userId,
      clientRequestId,
      ...(clientViewerId ? { clientViewerId } : {}),
      daemonGeneration,
      createdAt: now,
    });
    return serverRequestId;
  }

  private consumePendingWsRequest(serverRequestId: string, generation: number): PendingWsRequest | null {
    const entry = this.pendingWsRequests.get(serverRequestId);
    if (!entry) return null;
    this.pendingWsRequests.delete(serverRequestId);
    if (entry.daemonGeneration !== generation) return null;
    return entry;
  }

  private clearPendingWsRequests(): void {
    this.pendingWsRequests.clear();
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
  ): void {
    const reply: KvmStateMessage = {
      type: KVM_MSG.STATE,
      state,
      capabilities: this.hooks.daemonCapabilities(),
      error,
      message,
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
