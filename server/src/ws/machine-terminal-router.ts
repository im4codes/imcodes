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
  MACHINE_TERMINAL_ERROR,
  MACHINE_TERMINAL_LIMITS,
  MACHINE_TERMINAL_MSG,
  isMachineTerminalNamespaceType,
  validateMachineTerminalBrowserMessage,
  validateMachineTerminalDaemonMessage,
  type MachineTerminalAttach,
  type MachineTerminalErrorCode,
  type MachineTerminalOpen,
} from '../../../shared/machine-terminal.js';
import logger from '../util/logger.js';

export type MachineTerminalAdmissionOutcome =
  | { allowed: true }
  | {
      allowed: false;
      code:
        | typeof MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN
        | typeof MACHINE_TERMINAL_ERROR.EXEC_DISABLED
        | typeof MACHINE_TERMINAL_ERROR.RATE_LIMITED
        | typeof MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED;
    };

export interface MachineTerminalRouterHooks {
  serverId(): string;
  database(): Database | null;
  daemonAvailable(): boolean;
  daemonSupportsTerminal(): boolean;
  daemonSupportsTerminalReattach?(): boolean;
  daemonGeneration(): number;
  sendDaemon(message: Record<string, unknown>, generation: number): boolean;
  sendBrowser(socket: WebSocket, message: Record<string, unknown>): void;
  browserBufferedBytes?(socket: WebSocket): number;
  daemonBufferedBytes?(): number;
  browserBackpressureLimitBytes?: number;
  daemonBackpressureLimitBytes?: number;
  authorizeTerminalOpen?(
    userId: string,
    open: MachineTerminalOpen,
  ): Promise<MachineTerminalAdmissionOutcome>;
  checkTerminalAccess?(userId: string): Promise<MachineTerminalAdmissionOutcome>;
  audit?(event: string, fields: Readonly<Record<string, string | number | boolean>>): void;
}

interface MachineTerminalSessionRoute {
  daemonTerminalId: string;
  clientTerminalId: string;
  userId: string;
  socket: WebSocket | null;
  daemonGeneration: number;
  state: 'authorizing' | 'opening' | 'active' | 'closing' | 'exited';
  shell: string;
  cols: number;
  rows: number;
  pid?: number;
  resumable: boolean;
  openedOnce: boolean;
  browserDetached: boolean;
  daemonDetached: boolean;
  pendingAuthGeneration?: number;
  closeTimer?: ReturnType<typeof setTimeout>;
  exitedInfo?: {
    exitCode: number | null;
    signal?: string | null;
    reason?: string;
    exitedAt: number;
  };
}

const CLOSE_CLEANUP_TIMEOUT_MS = 3_000;
const EXITED_TOMBSTONE_TTL_MS = 300_000;
const MAX_EXITED_TOMBSTONES_PER_SERVER = 16;
const PENDING_CLOSE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_CLOSES_PER_SERVER = 128;

interface PendingMachineTerminalClose {
  daemonTerminalId: string;
  clientTerminalId?: string;
  userId: string;
  reason: string;
  queuedAt: number;
}

const retainedRoutesByServer = new Map<string, Map<string, MachineTerminalSessionRoute>>();
const pendingClosesByServer = new Map<string, Map<string, PendingMachineTerminalClose>>();

/** Revoke/fence retained resumable terminals for a server even when no live WsBridge is attached. */
export function revokeRetainedMachineTerminalsForServer(
  serverId: string,
  reason: string = MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED,
): void {
  const retained = retainedRoutesByServer.get(serverId);
  if (!retained || retained.size === 0) return;
  let pending = pendingClosesByServer.get(serverId);
  if (!pending) {
    pending = new Map();
    pendingClosesByServer.set(serverId, pending);
  }
  const now = Date.now();
  for (const [tid, route] of retained) {
    if (route.state === 'exited') continue;
    pending.set(tid, {
      daemonTerminalId: tid,
      clientTerminalId: route.clientTerminalId,
      userId: route.userId,
      reason,
      queuedAt: now,
    });
  }
  while (pending.size > MAX_PENDING_CLOSES_PER_SERVER) {
    const oldest = pending.keys().next().value;
    if (!oldest) break;
    pending.delete(oldest);
  }
  retainedRoutesByServer.delete(serverId);
}

export class MachineTerminalRouter {
  private readonly routesByDaemonId = new Map<string, MachineTerminalSessionRoute>();
  private readonly socketClientIndex = new Map<WebSocket, Map<string, string>>();
  private currentDaemonGeneration = 0;

  constructor(private readonly hooks: MachineTerminalRouterHooks) {
    this.adoptRetainedRoutes();
  }

  handlesType(type: unknown): boolean {
    return isMachineTerminalNamespaceType(type);
  }

  activeSessionCount(): number {
    let count = 0;
    for (const route of this.routesByDaemonId.values()) {
      if (route.state !== 'exited') count += 1;
    }
    return count;
  }

  setDaemonGeneration(generation: number): void {
    const prev = this.currentDaemonGeneration;
    this.currentDaemonGeneration = generation;
    if (prev !== generation) {
      for (const route of [...this.routesByDaemonId.values()]) {
        if (route.daemonGeneration === generation) continue;
        if (route.resumable && route.state !== 'authorizing' && route.state !== 'closing') {
          if (route.state !== 'exited') {
            route.daemonDetached = true;
            this.syncRetainedRoute(route);
          }
          continue;
        }
        this.revokeRoute(route, MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED);
      }
    }
  }

  suspendDaemonGeneration(generation: number): void {
    for (const route of [...this.routesByDaemonId.values()]) {
      if (route.daemonGeneration !== generation) continue;
      if (route.resumable && route.state !== 'authorizing' && route.state !== 'closing') {
        if (route.state !== 'exited') {
          route.daemonDetached = true;
          this.syncRetainedRoute(route);
        }
        continue;
      }
      this.revokeRoute(route, MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED);
    }
  }

  stopAll(reason: MachineTerminalErrorCode | string = MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED): void {
    const sid = this.hooks.serverId();
    for (const route of this.routesByDaemonId.values()) {
      if (route.resumable && route.state !== 'authorizing' && route.state !== 'exited') {
        this.recordPendingClose(route.daemonTerminalId, route.userId, String(reason), route.clientTerminalId);
      }
    }
    revokeRetainedMachineTerminalsForServer(sid, String(reason));
    this.terminateRoutesWhere(() => true, reason);
  }

  dropSocket(socket: WebSocket): void {
    this.socketClientIndex.delete(socket);
    for (const route of [...this.routesByDaemonId.values()]) {
      if (route.socket !== socket) continue;
      if (route.resumable && (route.state === 'opening' || route.state === 'active')) {
        route.socket = null;
        route.browserDetached = true;
        this.syncRetainedRoute(route);
        if (this.hooks.daemonAvailable() && !route.daemonDetached) {
          this.hooks.sendDaemon(
            {
              type: MACHINE_TERMINAL_MSG.DETACH,
              terminalId: route.daemonTerminalId,
              reason: 'browser_disconnected',
            },
            route.daemonGeneration,
          );
        }
        this.audit('machine_terminal.browser_detached', {
          terminalId: route.daemonTerminalId,
          userId: route.userId,
          state: route.state,
        });
        continue;
      }
      this.clearRouteTimer(route);
      this.deleteRouteRecord(route);
      if (route.state === 'opening' || route.state === 'active') {
        this.hooks.sendDaemon(
          {
            type: MACHINE_TERMINAL_MSG.CLOSE,
            terminalId: route.daemonTerminalId,
            reason: 'browser_disconnected',
          },
          route.daemonGeneration,
        );
      }
      this.audit('machine_terminal.browser_disconnected', {
        terminalId: route.daemonTerminalId,
        userId: route.userId,
        state: route.state,
      });
    }
  }

  async revalidateUser(userId?: string): Promise<void> {
    const candidates = [...this.routesByDaemonId.values()].filter(
      (route) => !userId || route.userId === userId,
    );
    if (candidates.length === 0) return;

    const uniqueUsers = [...new Set(candidates.map((route) => route.userId))];
    for (const uid of uniqueUsers) {
      const outcome = await this.evaluateRevalidationAccess(uid);
      if (outcome.allowed) continue;
      for (const route of [...this.routesByDaemonId.values()]) {
        if (route.userId !== uid) continue;
        this.revokeRoute(route, outcome.code);
      }
    }
  }

  async handleBrowser(socket: WebSocket, userId: string, message: unknown): Promise<boolean> {
    const rawType = (message as { type?: unknown } | null)?.type;
    if (!this.handlesType(rawType)) return false;

    const validated = validateMachineTerminalBrowserMessage(message);
    if (!validated.ok) {
      const tid = this.terminalIdFromRaw(message);
      const reqId = this.requestIdFromRaw(message);
      this.sendError(socket, tid, MACHINE_TERMINAL_ERROR.INVALID_REQUEST, validated.message, reqId);
      return true;
    }

    const msg = validated.value;
    switch (msg.type) {
      case MACHINE_TERMINAL_MSG.OPEN: {
        await this.handleOpen(socket, userId, msg);
        return true;
      }

      case MACHINE_TERMINAL_MSG.ATTACH: {
        await this.handleAttach(socket, userId, msg);
        return true;
      }

      case MACHINE_TERMINAL_MSG.INPUT: {
        const route = this.resolveBrowserRoute(socket, msg.terminalId);
        if (!route || route.userId !== userId) {
          this.sendError(socket, msg.terminalId, MACHINE_TERMINAL_ERROR.NOT_FOUND, 'terminal session not found');
          return true;
        }
        if (
          route.state === 'authorizing'
          || route.pendingAuthGeneration !== undefined
          || route.state === 'closing'
          || route.state === 'exited'
        ) {
          const awaitingAuth = route.state === 'authorizing' || route.pendingAuthGeneration !== undefined;
          this.sendError(
            socket,
            msg.terminalId,
            awaitingAuth ? MACHINE_TERMINAL_ERROR.BUSY : MACHINE_TERMINAL_ERROR.NOT_FOUND,
            awaitingAuth ? 'terminal session is authorizing' : 'terminal session is closing',
          );
          return true;
        }
        if (this.getDaemonBufferedBytes() >= this.daemonBackpressureLimitBytes()) {
          this.audit('machine_terminal.input_backpressure', {
            terminalId: route.daemonTerminalId,
            userId,
          });
          this.sendError(
            socket,
            msg.terminalId,
            MACHINE_TERMINAL_ERROR.BUSY,
            'controlled node outbound buffer is congested',
          );
          return true;
        }
        if (!this.hooks.sendDaemon(
          { ...(msg as unknown as Record<string, unknown>), terminalId: route.daemonTerminalId },
          route.daemonGeneration,
        )) {
          if (route.resumable) {
            route.daemonDetached = true;
            this.syncRetainedRoute(route);
            this.sendError(socket, msg.terminalId, MACHINE_TERMINAL_ERROR.TARGET_OFFLINE, 'controlled node temporarily offline');
          } else {
            this.revokeRoute(route, MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED);
          }
        }
        return true;
      }

      case MACHINE_TERMINAL_MSG.RESIZE: {
        const route = this.resolveBrowserRoute(socket, msg.terminalId);
        if (!route || route.userId !== userId) {
          this.sendError(socket, msg.terminalId, MACHINE_TERMINAL_ERROR.NOT_FOUND, 'terminal session not found');
          return true;
        }
        if (
          route.state === 'authorizing'
          || route.pendingAuthGeneration !== undefined
          || route.state === 'closing'
          || route.state === 'exited'
        ) {
          return true;
        }
        route.cols = msg.cols;
        route.rows = msg.rows;
        this.syncRetainedRoute(route);
        if (this.getDaemonBufferedBytes() >= this.daemonBackpressureLimitBytes()) {
          this.audit('machine_terminal.resize_backpressure', {
            terminalId: route.daemonTerminalId,
            userId,
          });
          this.sendError(
            socket,
            msg.terminalId,
            MACHINE_TERMINAL_ERROR.BUSY,
            'controlled node outbound buffer is congested',
          );
          return true;
        }
        if (!this.hooks.sendDaemon(
          { ...(msg as unknown as Record<string, unknown>), terminalId: route.daemonTerminalId },
          route.daemonGeneration,
        )) {
          if (route.resumable) {
            route.daemonDetached = true;
            this.syncRetainedRoute(route);
            this.sendError(socket, msg.terminalId, MACHINE_TERMINAL_ERROR.TARGET_OFFLINE, 'controlled node temporarily offline');
          } else {
            this.revokeRoute(route, MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED);
          }
        }
        return true;
      }

      case MACHINE_TERMINAL_MSG.CLOSE: {
        const route = this.resolveBrowserRoute(socket, msg.terminalId)
          ?? this.findRouteForUserClose(userId, msg.terminalId);
        if (!route || route.userId !== userId) {
          const pending = this.findPendingCloseForUser(userId, msg.terminalId);
          if (pending && this.hooks.daemonAvailable()) {
            this.hooks.sendDaemon(
              {
                type: MACHINE_TERMINAL_MSG.CLOSE,
                terminalId: pending.daemonTerminalId,
                reason: msg.reason ?? pending.reason,
              },
              this.hooks.daemonGeneration(),
            );
          } else if (!route && msg.terminalId.startsWith('trm_')) {
            this.recordPendingClose(msg.terminalId, userId, msg.reason ?? 'user_closed');
          }
          return true;
        }
        this.removeSocketClientMapping(route);
        if (route.state === 'authorizing' || route.state === 'exited') {
          this.clearRouteTimer(route);
          this.deleteRouteRecord(route);
          return true;
        }
        if (route.state === 'closing') {
          return true;
        }
        route.state = 'closing';
        this.deleteRetainedRoute(route.daemonTerminalId);
        const closeReason = msg.reason ?? 'user_closed';
        const forwarded = this.hooks.sendDaemon(
          { ...(msg as unknown as Record<string, unknown>), terminalId: route.daemonTerminalId },
          route.daemonGeneration,
        );
        if (route.resumable || !forwarded) {
          this.recordPendingClose(route.daemonTerminalId, userId, closeReason, route.clientTerminalId);
        }
        if (!forwarded) {
          this.clearRouteTimer(route);
          this.deleteRouteRecord(route);
          if (route.socket) {
            this.hooks.sendBrowser(route.socket, {
              type: MACHINE_TERMINAL_MSG.EXIT,
              terminalId: route.clientTerminalId,
              exitCode: null,
              reason: msg.reason ?? MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED,
            });
          }
          return true;
        }
        this.clearRouteTimer(route);
        route.closeTimer = setTimeout(() => {
          const cur = this.routesByDaemonId.get(route.daemonTerminalId);
          if (cur === route) {
            this.deleteRouteRecord(route);
          }
        }, CLOSE_CLEANUP_TIMEOUT_MS);
        route.closeTimer.unref?.();
        this.audit('machine_terminal.close_requested', {
          terminalId: route.daemonTerminalId,
          userId,
        });
        return true;
      }
    }
  }

  handleDaemon(message: unknown, generation: number): boolean {
    const rawType = (message as { type?: unknown } | null)?.type;
    if (!this.handlesType(rawType)) return false;

    const validated = validateMachineTerminalDaemonMessage(message);
    if (!validated.ok) {
      logger.warn(
        { serverId: this.hooks.serverId(), type: String(rawType), reason: validated.message },
        'Dropped invalid daemon machine.terminal frame',
      );
      return true;
    }

    const msg = validated.value;
    if (msg.type === MACHINE_TERMINAL_MSG.SYNC) {
      this.handleDaemonSync(msg, generation);
      return true;
    }
    const daemonTerminalId = msg.terminalId;
    if (!daemonTerminalId) {
      return true;
    }
    const route = this.routesByDaemonId.get(daemonTerminalId);
    if (!route || route.daemonGeneration !== generation) {
      return true;
    }

    const clientFrame: Record<string, unknown> = {
      ...(msg as unknown as Record<string, unknown>),
      terminalId: route.clientTerminalId,
    };

    if (msg.type === MACHINE_TERMINAL_MSG.OPENED) {
      if (route.state === 'closing' || route.pendingAuthGeneration !== undefined) {
        return true;
      }
      if (route.state === 'opening' || route.state === 'active') {
        route.state = 'active';
      }
      route.openedOnce = true;
      route.daemonDetached = false;
      route.shell = msg.shell;
      route.cols = msg.cols;
      route.rows = msg.rows;
      if (typeof msg.pid === 'number') route.pid = msg.pid;
      route.resumable = route.resumable && msg.resumable === true;
      clientFrame.resumable = route.resumable;
      clientFrame.sessionId = route.daemonTerminalId;
      this.syncRetainedRoute(route);
      if (route.browserDetached || !route.socket) {
        if (route.resumable) {
          this.hooks.sendDaemon(
            {
              type: MACHINE_TERMINAL_MSG.DETACH,
              terminalId: route.daemonTerminalId,
              reason: 'browser_detached',
            },
            generation,
          );
        }
      } else {
        this.hooks.sendBrowser(route.socket, clientFrame);
      }
      this.audit('machine_terminal.opened', {
        terminalId: daemonTerminalId,
        userId: route.userId,
        shell: msg.shell,
        cols: msg.cols,
        rows: msg.rows,
        resumable: route.resumable,
        resumed: Boolean(msg.resumed),
      });
      return true;
    }

    if (msg.type === MACHINE_TERMINAL_MSG.OUTPUT || msg.type === MACHINE_TERMINAL_MSG.SNAPSHOT) {
      if (
        route.state === 'closing'
        || route.pendingAuthGeneration !== undefined
        || route.browserDetached
        || !route.socket
      ) {
        return true;
      }
      if (this.getBrowserBufferedBytes(route.socket) >= this.browserBackpressureLimitBytes()) {
        if (route.resumable) {
          const slowSocket = route.socket;
          this.removeSocketClientMapping(route);
          route.socket = null;
          route.browserDetached = true;
          this.syncRetainedRoute(route);
          this.hooks.sendDaemon(
            {
              type: MACHINE_TERMINAL_MSG.DETACH,
              terminalId: route.daemonTerminalId,
              reason: 'browser_backpressure',
            },
            generation,
          );
          this.sendError(
            slowSocket,
            route.clientTerminalId,
            MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE,
            'browser outbound buffer congested; session preserved in background',
          );
        } else {
          this.revokeRoute(route, MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE);
        }
        return true;
      }
      this.hooks.sendBrowser(route.socket, clientFrame);
      return true;
    }

    if (msg.type === MACHINE_TERMINAL_MSG.EXIT) {
      const wasClosing = route.state === 'closing';
      this.clearPendingClose(daemonTerminalId);
      this.clearRouteTimer(route);
      if (!wasClosing && route.resumable && (route.browserDetached || !route.socket)) {
        route.state = 'exited';
        route.exitedInfo = {
          exitCode: msg.exitCode,
          ...(msg.signal !== undefined ? { signal: msg.signal } : {}),
          ...(msg.reason !== undefined ? { reason: msg.reason } : {}),
          exitedAt: Date.now(),
        };
        this.syncRetainedRoute(route);
        return true;
      }
      this.removeSocketClientMapping(route);
      this.deleteRouteRecord(route);
      if (!wasClosing && route.socket) {
        this.hooks.sendBrowser(route.socket, clientFrame);
      }
      this.audit('machine_terminal.exit', {
        terminalId: daemonTerminalId,
        userId: route.userId,
        ...(msg.exitCode !== null ? { exitCode: msg.exitCode } : {}),
        ...(msg.reason ? { reason: msg.reason } : {}),
      });
      return true;
    }

    if (msg.type === MACHINE_TERMINAL_MSG.ERROR) {
      if (msg.code === MACHINE_TERMINAL_ERROR.NOT_FOUND) {
        this.clearPendingClose(daemonTerminalId);
      }
      if (
        route.state === 'closing'
        || msg.code === MACHINE_TERMINAL_ERROR.NOT_FOUND
        || (route.state === 'opening' && !route.openedOnce)
      ) {
        this.clearRouteTimer(route);
        this.removeSocketClientMapping(route);
        this.deleteRouteRecord(route);
      }
      if (
        route.state !== 'closing'
        && route.pendingAuthGeneration === undefined
        && !route.browserDetached
        && route.socket
      ) {
        this.hooks.sendBrowser(route.socket, clientFrame);
      }
      this.audit('machine_terminal.daemon_error', {
        terminalId: daemonTerminalId,
        userId: route.userId,
        code: msg.code,
      });
      return true;
    }

    return true;
  }

  private async handleOpen(
    socket: WebSocket,
    userId: string,
    msg: MachineTerminalOpen,
  ): Promise<void> {
    if (!this.hooks.daemonAvailable()) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.TARGET_OFFLINE,
        'controlled node is offline',
        msg.requestId,
      );
      return;
    }
    if (!this.hooks.daemonSupportsTerminal()) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.UNSUPPORTED,
        'controlled node does not support interactive terminals (machine.terminal.v1)',
        msg.requestId,
      );
      return;
    }
    if (this.getDaemonBufferedBytes() >= this.daemonBackpressureLimitBytes()) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.BUSY,
        'controlled node outbound buffer is congested',
        msg.requestId,
      );
      return;
    }
    if (this.socketClientIndex.get(socket)?.has(msg.terminalId)) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.DUPLICATE_TERMINAL_ID,
        'terminal session already exists',
        msg.requestId,
      );
      return;
    }
    if (this.activeSessionCount() >= MACHINE_TERMINAL_LIMITS.MAX_CONCURRENT_SESSIONS) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.BUSY,
        'maximum concurrent terminal sessions reached',
        msg.requestId,
      );
      return;
    }

    const generation = this.hooks.daemonGeneration();
    const resumable = msg.resumable === true && Boolean(this.hooks.daemonSupportsTerminalReattach?.());
    const daemonTerminalId = `trm_${randomBytes(12).toString('hex')}`;
    const route: MachineTerminalSessionRoute = {
      daemonTerminalId,
      clientTerminalId: msg.terminalId,
      userId,
      socket,
      daemonGeneration: generation,
      state: 'authorizing',
      shell: msg.shell ?? 'default',
      cols: msg.cols,
      rows: msg.rows,
      resumable,
      openedOnce: false,
      browserDetached: false,
      daemonDetached: false,
    };
    this.routesByDaemonId.set(daemonTerminalId, route);
    let clientMap = this.socketClientIndex.get(socket);
    if (!clientMap) {
      clientMap = new Map();
      this.socketClientIndex.set(socket, clientMap);
    }
    clientMap.set(msg.terminalId, daemonTerminalId);

    let decision: MachineTerminalAdmissionOutcome;
    try {
      decision = await this.evaluateOpenAccess(userId, msg);
    } catch (err) {
      logger.warn({ err, serverId: this.hooks.serverId(), userId }, 'Terminal open access gate failed');
      decision = { allowed: false, code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN };
    }

    const current = this.routesByDaemonId.get(daemonTerminalId);
    if (current !== route) {
      // Closed/stopped/dropped during async DB admission check.
      return;
    }
    if (!decision.allowed) {
      this.removeSocketClientMapping(route);
      this.deleteRouteRecord(route);
      this.audit('machine_terminal.open_denied', {
        terminalId: daemonTerminalId,
        userId,
        code: decision.code,
      });
      this.sendError(socket, msg.terminalId, decision.code, 'terminal access denied', msg.requestId);
      return;
    }

    if (!this.hooks.daemonAvailable() || this.hooks.daemonGeneration() !== generation) {
      this.removeSocketClientMapping(route);
      this.deleteRouteRecord(route);
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.TARGET_OFFLINE,
        'controlled node disconnected during open',
        msg.requestId,
      );
      return;
    }

    route.state = 'opening';
    this.syncRetainedRoute(route);
    const sent = this.hooks.sendDaemon(
      {
        ...(msg as unknown as Record<string, unknown>),
        terminalId: daemonTerminalId,
        ...(resumable ? { resumable: true, ownerId: userId } : {}),
      },
      generation,
    );
    if (!sent) {
      this.removeSocketClientMapping(route);
      this.deleteRouteRecord(route);
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.TARGET_OFFLINE,
        'failed to forward terminal open to controlled node',
        msg.requestId,
      );
      return;
    }

    this.audit('machine_terminal.open_forwarded', {
      terminalId: daemonTerminalId,
      userId,
      shell: route.shell,
      cols: msg.cols,
      rows: msg.rows,
    });
  }

  private async handleAttach(
    socket: WebSocket,
    userId: string,
    msg: MachineTerminalAttach,
  ): Promise<void> {
    this.pruneExpiredTombstones();
    const pendingMatch = this.findPendingCloseForUser(userId, msg.sessionId ?? msg.terminalId);
    if (pendingMatch || (msg.sessionId && pendingClosesByServer.get(this.hooks.serverId())?.has(msg.sessionId))) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.NOT_FOUND,
        'terminal session was closed',
        msg.requestId,
      );
      return;
    }

    const candidateRoute = this.findAttachCandidateRoute(userId, msg);
    if (candidateRoute && candidateRoute.userId !== userId) {
      this.audit('machine_terminal.attach_forbidden', {
        terminalId: candidateRoute.daemonTerminalId,
        userId,
      });
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN,
        'terminal session belongs to another user',
        msg.requestId,
      );
      return;
    }

    if (candidateRoute && candidateRoute.state === 'exited' && candidateRoute.exitedInfo) {
      this.deleteRouteRecord(candidateRoute);
      this.hooks.sendBrowser(socket, {
        type: MACHINE_TERMINAL_MSG.EXIT,
        terminalId: msg.terminalId,
        exitCode: candidateRoute.exitedInfo.exitCode,
        ...(candidateRoute.exitedInfo.signal !== undefined ? { signal: candidateRoute.exitedInfo.signal } : {}),
        ...(candidateRoute.exitedInfo.reason !== undefined ? { reason: candidateRoute.exitedInfo.reason } : {}),
      });
      return;
    }

    const decision = await this.evaluateRevalidationAccess(userId);
    const liveCandidate = candidateRoute ? this.routesByDaemonId.get(candidateRoute.daemonTerminalId) : undefined;
    if (!decision.allowed) {
      if (liveCandidate && liveCandidate === candidateRoute) {
        this.revokeRoute(liveCandidate, decision.code);
      }
      this.sendError(socket, msg.terminalId, decision.code, 'terminal access denied', msg.requestId);
      return;
    }

    if (candidateRoute && liveCandidate !== candidateRoute) {
      this.sendError(socket, msg.terminalId, MACHINE_TERMINAL_ERROR.NOT_FOUND, 'terminal session not found', msg.requestId);
      return;
    }

    const postAuthPending = this.findPendingCloseForUser(userId, msg.sessionId ?? msg.terminalId);
    if (postAuthPending || (msg.sessionId && pendingClosesByServer.get(this.hooks.serverId())?.has(msg.sessionId))) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.NOT_FOUND,
        'terminal session was closed',
        msg.requestId,
      );
      return;
    }

    if (!this.hooks.daemonAvailable()) {
      if (candidateRoute && candidateRoute.state !== 'closing') {
        this.bindSocketToRoute(socket, msg.terminalId, candidateRoute, { keepDetachedState: false });
        candidateRoute.daemonDetached = true;
        this.syncRetainedRoute(candidateRoute);
      }
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.TARGET_OFFLINE,
        'controlled node is offline',
        msg.requestId,
      );
      return;
    }

    if (!this.hooks.daemonSupportsTerminal()) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.UNSUPPORTED,
        'controlled node does not support interactive terminals (machine.terminal.v1)',
        msg.requestId,
      );
      return;
    }

    if (!this.hooks.daemonSupportsTerminalReattach?.()) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.UNSUPPORTED,
        'controlled node does not support terminal reattach (machine.terminal.reattach.v1)',
        msg.requestId,
      );
      return;
    }

    if (this.getDaemonBufferedBytes() >= this.daemonBackpressureLimitBytes()) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.BUSY,
        'controlled node outbound buffer is congested',
        msg.requestId,
      );
      return;
    }

    const existingSocketMapping = this.socketClientIndex.get(socket)?.get(msg.terminalId);
    if (
      existingSocketMapping
      && candidateRoute
      && existingSocketMapping !== candidateRoute.daemonTerminalId
    ) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.DUPLICATE_TERMINAL_ID,
        'terminal session already exists',
        msg.requestId,
      );
      return;
    }

    const generation = this.hooks.daemonGeneration();
    if (candidateRoute) {
      if (candidateRoute.state === 'closing' || candidateRoute.state === 'exited') {
        this.sendError(socket, msg.terminalId, MACHINE_TERMINAL_ERROR.NOT_FOUND, 'terminal session is closing', msg.requestId);
        return;
      }
      this.bindSocketToRoute(socket, msg.terminalId, candidateRoute, { keepDetachedState: false });
      candidateRoute.daemonGeneration = generation;
      candidateRoute.pendingAuthGeneration = undefined;
      candidateRoute.daemonDetached = false;
      if (candidateRoute.state === 'opening' && candidateRoute.openedOnce) {
        candidateRoute.state = 'active';
      }
      candidateRoute.cols = msg.cols;
      candidateRoute.rows = msg.rows;
      this.syncRetainedRoute(candidateRoute);
      const sent = this.hooks.sendDaemon(
        {
          type: MACHINE_TERMINAL_MSG.ATTACH,
          terminalId: candidateRoute.daemonTerminalId,
          ownerId: userId,
          cols: msg.cols,
          rows: msg.rows,
          ...(msg.afterSeq !== undefined ? { afterSeq: msg.afterSeq } : {}),
          ...(msg.forceSnapshot !== undefined ? { forceSnapshot: msg.forceSnapshot } : {}),
          ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
        },
        generation,
      );
      if (!sent) {
        candidateRoute.daemonDetached = true;
        this.sendError(
          socket,
          msg.terminalId,
          MACHINE_TERMINAL_ERROR.TARGET_OFFLINE,
          'failed to forward terminal attach to controlled node',
          msg.requestId,
        );
      }
      return;
    }

    if (!msg.sessionId) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.NOT_FOUND,
        'terminal session not found',
        msg.requestId,
      );
      return;
    }

    if (this.activeSessionCount() >= MACHINE_TERMINAL_LIMITS.MAX_CONCURRENT_SESSIONS) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.BUSY,
        'maximum concurrent terminal sessions reached',
        msg.requestId,
      );
      return;
    }

    const daemonTerminalId = msg.sessionId;
    const provisional: MachineTerminalSessionRoute = {
      daemonTerminalId,
      clientTerminalId: msg.terminalId,
      userId,
      socket,
      daemonGeneration: generation,
      state: 'opening',
      shell: 'default',
      cols: msg.cols,
      rows: msg.rows,
      resumable: true,
      openedOnce: true,
      browserDetached: false,
      daemonDetached: false,
    };
    this.routesByDaemonId.set(daemonTerminalId, provisional);
    let clientMap = this.socketClientIndex.get(socket);
    if (!clientMap) {
      clientMap = new Map();
      this.socketClientIndex.set(socket, clientMap);
    }
    clientMap.set(msg.terminalId, daemonTerminalId);
    const sent = this.hooks.sendDaemon(
      {
        type: MACHINE_TERMINAL_MSG.ATTACH,
        terminalId: daemonTerminalId,
        ownerId: userId,
        cols: msg.cols,
        rows: msg.rows,
        ...(msg.afterSeq !== undefined ? { afterSeq: msg.afterSeq } : {}),
        ...(msg.forceSnapshot !== undefined ? { forceSnapshot: msg.forceSnapshot } : {}),
        ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      },
      generation,
    );
    if (!sent) {
      this.removeSocketClientMapping(provisional);
      this.deleteRouteRecord(provisional);
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.TARGET_OFFLINE,
        'failed to forward terminal attach to controlled node',
        msg.requestId,
      );
    }
  }

  private handleDaemonSync(
    msg: {
      sessions: Array<{ terminalId: string; ownerId: string; shell: string; cols: number; rows: number; pid?: number }>;
      exited?: Array<{ terminalId: string; ownerId: string; exitCode: number | null; signal?: string | null; reason?: string }>;
    },
    generation: number,
  ): void {
    this.pruneExpiredTombstones();
    const liveIds = new Set(msg.sessions.map((s) => s.terminalId));
    const exitedMap = new Map((msg.exited ?? []).map((e) => [e.terminalId, e]));
    const pendingMap = pendingClosesByServer.get(this.hooks.serverId());
    if (pendingMap) {
      for (const tid of [...pendingMap.keys()]) {
        if (!liveIds.has(tid)) {
          pendingMap.delete(tid);
        }
      }
      if (pendingMap.size === 0) {
        pendingClosesByServer.delete(this.hooks.serverId());
      }
    }

    const adoptedOwnerIds = new Set<string>();
    for (const s of msg.sessions) {
      const pending = pendingClosesByServer.get(this.hooks.serverId())?.get(s.terminalId);
      const existing = this.routesByDaemonId.get(s.terminalId);
      const pendingMatches = Boolean(pending && (pending.userId === s.ownerId || pending.userId === '*'));
      if (pendingMatches || existing?.state === 'closing') {
        const closeReason = pending?.reason ?? 'session_closed';
        if (existing) {
          this.clearRouteTimer(existing);
          this.removeSocketClientMapping(existing);
          this.deleteRouteRecord(existing);
        }
        this.hooks.sendDaemon(
          {
            type: MACHINE_TERMINAL_MSG.CLOSE,
            terminalId: s.terminalId,
            reason: closeReason,
          },
          generation,
        );
        continue;
      }
      if (existing) {
        if (existing.userId !== s.ownerId) continue;
        existing.daemonGeneration = generation;
        existing.daemonDetached = true;
        existing.pendingAuthGeneration = generation;
        existing.openedOnce = true;
        existing.resumable = true;
        existing.shell = s.shell;
        existing.cols = s.cols;
        existing.rows = s.rows;
        if (typeof s.pid === 'number') existing.pid = s.pid;
        this.syncRetainedRoute(existing);
        adoptedOwnerIds.add(s.ownerId);
      } else {
        const adopted: MachineTerminalSessionRoute = {
          daemonTerminalId: s.terminalId,
          clientTerminalId: s.terminalId,
          userId: s.ownerId,
          socket: null,
          daemonGeneration: generation,
          pendingAuthGeneration: generation,
          state: 'active',
          shell: s.shell,
          cols: s.cols,
          rows: s.rows,
          ...(typeof s.pid === 'number' ? { pid: s.pid } : {}),
          resumable: true,
          openedOnce: true,
          browserDetached: true,
          daemonDetached: true,
        };
        this.routesByDaemonId.set(s.terminalId, adopted);
        this.syncRetainedRoute(adopted);
        adoptedOwnerIds.add(s.ownerId);
      }
    }

    if (adoptedOwnerIds.size > 0) {
      void this.revalidateAdoptedSyncUsers(generation, [...adoptedOwnerIds]);
    }

    for (const [tid, ex] of exitedMap) {
      const existing = this.routesByDaemonId.get(tid);
      if (existing && existing.userId !== ex.ownerId) continue;
      if (existing && !existing.browserDetached && existing.socket && existing.state !== 'closing') {
        this.clearRouteTimer(existing);
        this.removeSocketClientMapping(existing);
        this.deleteRouteRecord(existing);
        this.hooks.sendBrowser(existing.socket, {
          type: MACHINE_TERMINAL_MSG.EXIT,
          terminalId: existing.clientTerminalId,
          exitCode: ex.exitCode,
          ...(ex.signal !== undefined ? { signal: ex.signal } : {}),
          ...(ex.reason !== undefined ? { reason: ex.reason } : {}),
        });
      } else {
        const tombstone: MachineTerminalSessionRoute = existing ?? {
          daemonTerminalId: tid,
          clientTerminalId: tid,
          userId: ex.ownerId,
          socket: null,
          daemonGeneration: generation,
          state: 'exited',
          shell: 'default',
          cols: 80,
          rows: 24,
          resumable: true,
          openedOnce: true,
          browserDetached: true,
          daemonDetached: true,
        };
        tombstone.state = 'exited';
        tombstone.exitedInfo = {
          exitCode: ex.exitCode,
          ...(ex.signal !== undefined ? { signal: ex.signal } : {}),
          ...(ex.reason !== undefined ? { reason: ex.reason } : {}),
          exitedAt: Date.now(),
        };
        this.routesByDaemonId.set(tid, tombstone);
        this.syncRetainedRoute(tombstone);
      }
    }

    // Any previously active/opening route NOT in liveIds and NOT in exitedMap from an older
    // daemon generation is gone (e.g. edge process restarted). Never silently recreate it.
    for (const route of [...this.routesByDaemonId.values()]) {
      if (route.daemonGeneration === generation || route.state === 'exited') continue;
      if (liveIds.has(route.daemonTerminalId) || exitedMap.has(route.daemonTerminalId)) continue;
      this.clearRouteTimer(route);
      this.removeSocketClientMapping(route);
      this.deleteRouteRecord(route);
      if (!route.browserDetached && route.socket) {
        this.hooks.sendBrowser(route.socket, {
          type: MACHINE_TERMINAL_MSG.EXIT,
          terminalId: route.clientTerminalId,
          exitCode: null,
          reason: MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED,
        });
      }
    }
  }

  private async evaluateOpenAccess(
    userId: string,
    open: MachineTerminalOpen,
  ): Promise<MachineTerminalAdmissionOutcome> {
    if (this.hooks.authorizeTerminalOpen) {
      return this.hooks.authorizeTerminalOpen(userId, open);
    }
    const db = this.hooks.database();
    if (!db) {
      return { allowed: false, code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN };
    }
    const gate = await gateMachineAction(db, {
      token: undefined,
      signingKey: '',
      authenticatedSourceServerId: '',
      sourceOwnerUserId: userId,
      targetServerId: this.hooks.serverId(),
      action: MACHINE_ACTION.TERMINAL,
      now: Date.now(),
      payload: describeActionPayload(
        JSON.stringify({
          shell: open.shell ?? 'default',
          cols: open.cols,
          rows: open.rows,
          hasCwd: Boolean(open.cwd),
        }),
      ),
    });
    if (gate.ok) return { allowed: true };
    if (gate.status === 429) return { allowed: false, code: MACHINE_TERMINAL_ERROR.RATE_LIMITED };
    if (gate.reason === MACHINE_DENIAL_REASON.EXEC_DISABLED) {
      return { allowed: false, code: MACHINE_TERMINAL_ERROR.EXEC_DISABLED };
    }
    return { allowed: false, code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN };
  }

  private async evaluateRevalidationAccess(userId: string): Promise<MachineTerminalAdmissionOutcome> {
    if (this.hooks.checkTerminalAccess) {
      return this.hooks.checkTerminalAccess(userId);
    }
    const db = this.hooks.database();
    if (!db) {
      return { allowed: false, code: MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED };
    }
    try {
      const access = await resolveControlledMachineOperatorAccess(
        db,
        userId,
        this.hooks.serverId(),
        Date.now(),
      );
      if (!access) {
        return { allowed: false, code: MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED };
      }
      const decision = evaluateMachineAction(
        {
          accessRole: access.access_role,
          accessSource: access.access_source,
          execGranted: access.exec_granted === true,
          execEnabled: access.exec_enabled === true,
          participantTurn: false,
        },
        MACHINE_ACTION.TERMINAL,
      );
      if (decision.allowed) return { allowed: true };
      return {
        allowed: false,
        code: decision.reason === MACHINE_DENIAL_REASON.EXEC_DISABLED
          ? MACHINE_TERMINAL_ERROR.EXEC_DISABLED
          : MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED,
      };
    } catch {
      return { allowed: false, code: MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED };
    }
  }

  private resolveBrowserRoute(
    socket: WebSocket,
    clientTerminalId: string,
  ): MachineTerminalSessionRoute | undefined {
    const daemonTerminalId = this.socketClientIndex.get(socket)?.get(clientTerminalId);
    if (!daemonTerminalId) return undefined;
    return this.routesByDaemonId.get(daemonTerminalId);
  }

  private removeSocketClientMapping(route: MachineTerminalSessionRoute): void {
    if (!route.socket) return;
    const map = this.socketClientIndex.get(route.socket);
    if (!map) return;
    if (map.get(route.clientTerminalId) === route.daemonTerminalId) {
      map.delete(route.clientTerminalId);
      if (map.size === 0) {
        this.socketClientIndex.delete(route.socket);
      }
    }
  }

  private bindSocketToRoute(
    socket: WebSocket,
    clientTerminalId: string,
    route: MachineTerminalSessionRoute,
    options: { keepDetachedState: boolean },
  ): void {
    if (route.socket && (route.socket !== socket || route.clientTerminalId !== clientTerminalId)) {
      this.removeSocketClientMapping(route);
    }
    route.socket = socket;
    route.clientTerminalId = clientTerminalId;
    if (!options.keepDetachedState) {
      route.browserDetached = false;
    }
    let clientMap = this.socketClientIndex.get(socket);
    if (!clientMap) {
      clientMap = new Map();
      this.socketClientIndex.set(socket, clientMap);
    }
    clientMap.set(clientTerminalId, route.daemonTerminalId);
  }

  private async revalidateAdoptedSyncUsers(generation: number, userIds: string[]): Promise<void> {
    for (const uid of userIds) {
      const outcome = await this.evaluateRevalidationAccess(uid);
      if (!outcome.allowed) {
        for (const route of [...this.routesByDaemonId.values()]) {
          if (route.userId !== uid || route.daemonGeneration !== generation || route.state === 'exited') continue;
          this.revokeRoute(route, outcome.code);
        }
        continue;
      }
      const daemonReady = this.hooks.daemonAvailable() && this.hooks.daemonGeneration() === generation;
      for (const route of [...this.routesByDaemonId.values()]) {
        if (
          route.userId !== uid
          || route.daemonGeneration !== generation
          || route.state === 'exited'
          || route.state === 'closing'
        ) {
          continue;
        }
        if (route.pendingAuthGeneration === generation) {
          route.pendingAuthGeneration = undefined;
        }
        route.daemonDetached = !daemonReady;
        if (route.state === 'opening' && route.openedOnce) {
          route.state = 'active';
        }
        this.syncRetainedRoute(route);
      }
    }
  }

  private recordPendingClose(
    daemonTerminalId: string,
    userId: string,
    reason: string,
    clientTerminalId?: string,
  ): void {
    const sid = this.hooks.serverId();
    const now = Date.now();
    let pending = pendingClosesByServer.get(sid);
    if (!pending) {
      pending = new Map();
      pendingClosesByServer.set(sid, pending);
    }
    for (const [tid, item] of [...pending]) {
      if (now - item.queuedAt > PENDING_CLOSE_TTL_MS) {
        pending.delete(tid);
      }
    }
    pending.set(daemonTerminalId, {
      daemonTerminalId,
      ...(clientTerminalId ? { clientTerminalId } : {}),
      userId,
      reason,
      queuedAt: now,
    });
    while (pending.size > MAX_PENDING_CLOSES_PER_SERVER) {
      const oldest = pending.keys().next().value;
      if (!oldest) break;
      pending.delete(oldest);
    }
  }

  private clearPendingClose(daemonTerminalId: string): void {
    const sid = this.hooks.serverId();
    const pending = pendingClosesByServer.get(sid);
    if (!pending) return;
    pending.delete(daemonTerminalId);
    if (pending.size === 0) {
      pendingClosesByServer.delete(sid);
    }
  }

  private findRouteForUserClose(userId: string, terminalId: string): MachineTerminalSessionRoute | undefined {
    const direct = this.routesByDaemonId.get(terminalId);
    if (direct && direct.userId === userId && (!direct.socket || direct.browserDetached)) {
      return direct;
    }
    for (const route of this.routesByDaemonId.values()) {
      if (
        route.userId === userId
        && (!route.socket || route.browserDetached)
        && route.clientTerminalId === terminalId
      ) {
        return route;
      }
    }
    return undefined;
  }

  private findPendingCloseForUser(userId: string, terminalId: string): PendingMachineTerminalClose | undefined {
    const pending = pendingClosesByServer.get(this.hooks.serverId());
    if (!pending) return undefined;
    const direct = pending.get(terminalId);
    if (direct && direct.userId === userId) return direct;
    for (const item of pending.values()) {
      if (item.userId === userId && item.clientTerminalId === terminalId) {
        return item;
      }
    }
    return undefined;
  }

  private findAttachCandidateRoute(
    userId: string,
    msg: MachineTerminalAttach,
  ): MachineTerminalSessionRoute | undefined {
    if (msg.sessionId) {
      const bySession = this.routesByDaemonId.get(msg.sessionId);
      if (bySession) return bySession;
    }
    for (const route of this.routesByDaemonId.values()) {
      if (route.userId === userId && route.clientTerminalId === msg.terminalId) {
        return route;
      }
    }
    return undefined;
  }

  private adoptRetainedRoutes(): void {
    const serverRoutes = retainedRoutesByServer.get(this.hooks.serverId());
    if (!serverRoutes) return;
    const now = Date.now();
    for (const [tid, retained] of serverRoutes) {
      if (retained.state === 'exited' && retained.exitedInfo && now - retained.exitedInfo.exitedAt > EXITED_TOMBSTONE_TTL_MS) {
        serverRoutes.delete(tid);
        continue;
      }
      this.routesByDaemonId.set(tid, {
        ...retained,
        socket: null,
        browserDetached: true,
        closeTimer: undefined,
      });
    }
  }

  private syncRetainedRoute(route: MachineTerminalSessionRoute): void {
    if (!route.resumable || route.state === 'authorizing' || route.state === 'closing') return;
    const sid = this.hooks.serverId();
    let map = retainedRoutesByServer.get(sid);
    if (!map) {
      map = new Map();
      retainedRoutesByServer.set(sid, map);
    }
    map.set(route.daemonTerminalId, {
      ...route,
      socket: null,
      browserDetached: true,
      closeTimer: undefined,
    });
    this.pruneExpiredTombstones();
  }

  private deleteRetainedRoute(daemonTerminalId: string): void {
    const sid = this.hooks.serverId();
    const map = retainedRoutesByServer.get(sid);
    if (!map) return;
    map.delete(daemonTerminalId);
    if (map.size === 0) {
      retainedRoutesByServer.delete(sid);
    }
  }

  private deleteRouteRecord(route: MachineTerminalSessionRoute): void {
    this.routesByDaemonId.delete(route.daemonTerminalId);
    this.deleteRetainedRoute(route.daemonTerminalId);
  }

  private pruneExpiredTombstones(): void {
    const now = Date.now();
    const tombstones: MachineTerminalSessionRoute[] = [];
    for (const route of this.routesByDaemonId.values()) {
      if (route.state !== 'exited') continue;
      if (!route.exitedInfo || now - route.exitedInfo.exitedAt > EXITED_TOMBSTONE_TTL_MS) {
        this.deleteRouteRecord(route);
      } else {
        tombstones.push(route);
      }
    }
    if (tombstones.length > MAX_EXITED_TOMBSTONES_PER_SERVER) {
      tombstones.sort((a, b) => (a.exitedInfo?.exitedAt ?? 0) - (b.exitedInfo?.exitedAt ?? 0));
      for (const old of tombstones.slice(0, tombstones.length - MAX_EXITED_TOMBSTONES_PER_SERVER)) {
        this.deleteRouteRecord(old);
      }
    }
  }

  private terminateRoutesWhere(
    pred: (route: MachineTerminalSessionRoute) => boolean,
    reason: MachineTerminalErrorCode | string,
  ): void {
    for (const route of [...this.routesByDaemonId.values()]) {
      if (!pred(route)) continue;
      this.revokeRoute(route, reason);
    }
  }

  private revokeRoute(
    route: MachineTerminalSessionRoute,
    reason: MachineTerminalErrorCode | string,
  ): void {
    const prevState = route.state;
    const targetSocket = route.socket;
    this.clearRouteTimer(route);
    this.removeSocketClientMapping(route);
    this.deleteRouteRecord(route);
    if (prevState === 'opening' || prevState === 'active') {
      const forwarded = this.hooks.sendDaemon(
        {
          type: MACHINE_TERMINAL_MSG.CLOSE,
          terminalId: route.daemonTerminalId,
          reason: String(reason),
        },
        route.daemonGeneration,
      );
      if (route.resumable || !forwarded) {
        this.recordPendingClose(
          route.daemonTerminalId,
          route.userId,
          String(reason),
          route.clientTerminalId,
        );
      }
    }
    if (targetSocket) {
      if (reason === MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED) {
        this.hooks.sendBrowser(targetSocket, {
          type: MACHINE_TERMINAL_MSG.EXIT,
          terminalId: route.clientTerminalId,
          exitCode: null,
          reason,
        });
      } else {
        this.sendError(targetSocket, route.clientTerminalId, reason, 'terminal session terminated');
      }
    }
    this.audit('machine_terminal.revoked', {
      terminalId: route.daemonTerminalId,
      userId: route.userId,
      reason: String(reason),
    });
  }

  private browserBackpressureLimitBytes(): number {
    return (
      this.hooks.browserBackpressureLimitBytes
      ?? MACHINE_TERMINAL_LIMITS.SERVER_BROWSER_BACKPRESSURE_HIGH_WATER_BYTES
    );
  }

  private daemonBackpressureLimitBytes(): number {
    return (
      this.hooks.daemonBackpressureLimitBytes
      ?? MACHINE_TERMINAL_LIMITS.SERVER_DAEMON_BACKPRESSURE_HIGH_WATER_BYTES
    );
  }

  private getBrowserBufferedBytes(socket: WebSocket): number {
    if (this.hooks.browserBufferedBytes) return this.hooks.browserBufferedBytes(socket);
    const raw = (socket as { bufferedAmount?: unknown }).bufferedAmount;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  }

  private getDaemonBufferedBytes(): number {
    if (this.hooks.daemonBufferedBytes) return this.hooks.daemonBufferedBytes();
    return 0;
  }

  private sendError(
    socket: WebSocket,
    terminalId: string | undefined,
    code: MachineTerminalErrorCode | string,
    message?: string,
    requestId?: string,
  ): void {
    this.hooks.sendBrowser(socket, {
      type: MACHINE_TERMINAL_MSG.ERROR,
      ...(terminalId !== undefined ? { terminalId } : {}),
      code,
      ...(message !== undefined ? { message } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
    });
  }

  private clearRouteTimer(route: MachineTerminalSessionRoute): void {
    if (route.closeTimer) {
      clearTimeout(route.closeTimer);
      route.closeTimer = undefined;
    }
  }

  private terminalIdFromRaw(raw: unknown): string | undefined {
    const id = (raw as { terminalId?: unknown } | null)?.terminalId;
    return typeof id === 'string' && id.length <= MACHINE_TERMINAL_LIMITS.TERMINAL_ID_MAX_LEN
      ? id
      : undefined;
  }

  private requestIdFromRaw(raw: unknown): string | undefined {
    const id = (raw as { requestId?: unknown } | null)?.requestId;
    return typeof id === 'string' && id.length <= MACHINE_TERMINAL_LIMITS.MAX_REQUEST_ID_CHARS
      ? id
      : undefined;
  }

  private audit(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
    if (this.hooks.audit) {
      this.hooks.audit(event, fields);
      return;
    }
    logger.info({ serverId: this.hooks.serverId(), ...fields }, event);
  }
}
