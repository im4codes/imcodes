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
  daemonGeneration(): number;
  sendDaemon(message: Record<string, unknown>, generation: number): boolean;
  sendBrowser(socket: WebSocket, message: Record<string, unknown>): void;
  authorizeTerminalOpen?(
    userId: string,
    open: MachineTerminalOpen,
  ): Promise<MachineTerminalAdmissionOutcome>;
  checkTerminalAccess?(userId: string): Promise<MachineTerminalAdmissionOutcome>;
  audit?(event: string, fields: Readonly<Record<string, string | number | boolean>>): void;
}

interface MachineTerminalSessionRoute {
  terminalId: string;
  userId: string;
  socket: WebSocket;
  daemonGeneration: number;
  state: 'authorizing' | 'opening' | 'active' | 'closing';
  shell: string;
  closeTimer?: ReturnType<typeof setTimeout>;
}

const CLOSE_CLEANUP_TIMEOUT_MS = 3_000;

export class MachineTerminalRouter {
  private readonly sessions = new Map<string, MachineTerminalSessionRoute>();
  private currentDaemonGeneration = 0;

  constructor(private readonly hooks: MachineTerminalRouterHooks) {}

  handlesType(type: unknown): boolean {
    return isMachineTerminalNamespaceType(type);
  }

  activeSessionCount(): number {
    return this.sessions.size;
  }

  setDaemonGeneration(generation: number): void {
    const prev = this.currentDaemonGeneration;
    this.currentDaemonGeneration = generation;
    if (prev !== generation) {
      this.terminateRoutesWhere(
        (route) => route.daemonGeneration !== generation,
        MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED,
      );
    }
  }

  suspendDaemonGeneration(generation: number): void {
    this.terminateRoutesWhere(
      (route) => route.daemonGeneration === generation,
      MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED,
    );
  }

  stopAll(reason: MachineTerminalErrorCode | string = MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED): void {
    this.terminateRoutesWhere(() => true, reason);
  }

  dropSocket(socket: WebSocket): void {
    for (const [terminalId, route] of [...this.sessions]) {
      if (route.socket !== socket) continue;
      this.clearRouteTimer(route);
      this.sessions.delete(terminalId);
      if (route.state === 'opening' || route.state === 'active') {
        this.hooks.sendDaemon(
          {
            type: MACHINE_TERMINAL_MSG.CLOSE,
            terminalId,
            reason: 'browser_disconnected',
          },
          route.daemonGeneration,
        );
      }
      this.audit('machine_terminal.browser_disconnected', {
        terminalId,
        userId: route.userId,
        state: route.state,
      });
    }
  }

  async revalidateUser(userId?: string): Promise<void> {
    const candidates = [...this.sessions.values()].filter(
      (route) => !userId || route.userId === userId,
    );
    if (candidates.length === 0) return;

    const uniqueUsers = [...new Set(candidates.map((route) => route.userId))];
    for (const uid of uniqueUsers) {
      const outcome = await this.evaluateRevalidationAccess(uid);
      if (outcome.allowed) continue;
      for (const route of [...this.sessions.values()]) {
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

      case MACHINE_TERMINAL_MSG.INPUT: {
        const route = this.sessions.get(msg.terminalId);
        if (!route) {
          this.sendError(socket, msg.terminalId, MACHINE_TERMINAL_ERROR.NOT_FOUND, 'terminal session not found');
          return true;
        }
        if (route.socket !== socket || route.userId !== userId) {
          this.audit('machine_terminal.input_denied_owner_mismatch', {
            terminalId: msg.terminalId,
            actorUserId: userId,
          });
          this.sendError(
            socket,
            msg.terminalId,
            MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN,
            'terminal session belongs to another connection',
          );
          return true;
        }
        if (route.state === 'authorizing' || route.state === 'closing') {
          this.sendError(
            socket,
            msg.terminalId,
            route.state === 'closing' ? MACHINE_TERMINAL_ERROR.NOT_FOUND : MACHINE_TERMINAL_ERROR.BUSY,
            route.state === 'closing' ? 'terminal session is closing' : 'terminal session is authorizing',
          );
          return true;
        }
        if (!this.hooks.sendDaemon(msg as unknown as Record<string, unknown>, route.daemonGeneration)) {
          this.revokeRoute(route, MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED);
        }
        return true;
      }

      case MACHINE_TERMINAL_MSG.RESIZE: {
        const route = this.sessions.get(msg.terminalId);
        if (!route) {
          this.sendError(socket, msg.terminalId, MACHINE_TERMINAL_ERROR.NOT_FOUND, 'terminal session not found');
          return true;
        }
        if (route.socket !== socket || route.userId !== userId) {
          this.audit('machine_terminal.resize_denied_owner_mismatch', {
            terminalId: msg.terminalId,
            actorUserId: userId,
          });
          this.sendError(
            socket,
            msg.terminalId,
            MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN,
            'terminal session belongs to another connection',
          );
          return true;
        }
        if (route.state === 'authorizing' || route.state === 'closing') {
          return true;
        }
        if (!this.hooks.sendDaemon(msg as unknown as Record<string, unknown>, route.daemonGeneration)) {
          this.revokeRoute(route, MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED);
        }
        return true;
      }

      case MACHINE_TERMINAL_MSG.CLOSE: {
        const route = this.sessions.get(msg.terminalId);
        if (!route) {
          return true;
        }
        if (route.socket !== socket || route.userId !== userId) {
          this.audit('machine_terminal.close_denied_owner_mismatch', {
            terminalId: msg.terminalId,
            actorUserId: userId,
          });
          this.sendError(
            socket,
            msg.terminalId,
            MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN,
            'terminal session belongs to another connection',
          );
          return true;
        }
        if (route.state === 'authorizing') {
          this.clearRouteTimer(route);
          this.sessions.delete(msg.terminalId);
          return true;
        }
        if (route.state === 'closing') {
          return true;
        }
        route.state = 'closing';
        const forwarded = this.hooks.sendDaemon(
          msg as unknown as Record<string, unknown>,
          route.daemonGeneration,
        );
        if (!forwarded) {
          this.clearRouteTimer(route);
          this.sessions.delete(msg.terminalId);
          this.hooks.sendBrowser(route.socket, {
            type: MACHINE_TERMINAL_MSG.EXIT,
            terminalId: msg.terminalId,
            exitCode: null,
            reason: msg.reason ?? MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED,
          });
          return true;
        }
        this.clearRouteTimer(route);
        route.closeTimer = setTimeout(() => {
          const cur = this.sessions.get(msg.terminalId);
          if (cur === route) {
            this.sessions.delete(msg.terminalId);
          }
        }, CLOSE_CLEANUP_TIMEOUT_MS);
        route.closeTimer.unref?.();
        this.audit('machine_terminal.close_requested', {
          terminalId: msg.terminalId,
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
    const terminalId = msg.terminalId;
    if (!terminalId) {
      return true;
    }
    const route = this.sessions.get(terminalId);
    if (!route || route.daemonGeneration !== generation) {
      return true;
    }

    if (msg.type === MACHINE_TERMINAL_MSG.OPENED) {
      if (route.state === 'opening') {
        route.state = 'active';
      }
      this.hooks.sendBrowser(route.socket, msg as unknown as Record<string, unknown>);
      this.audit('machine_terminal.opened', {
        terminalId,
        userId: route.userId,
        shell: msg.shell,
        cols: msg.cols,
        rows: msg.rows,
      });
      return true;
    }

    if (msg.type === MACHINE_TERMINAL_MSG.OUTPUT) {
      if (route.state !== 'closing') {
        this.hooks.sendBrowser(route.socket, msg as unknown as Record<string, unknown>);
      }
      return true;
    }

    if (msg.type === MACHINE_TERMINAL_MSG.EXIT) {
      this.clearRouteTimer(route);
      this.sessions.delete(terminalId);
      this.hooks.sendBrowser(route.socket, msg as unknown as Record<string, unknown>);
      this.audit('machine_terminal.exit', {
        terminalId,
        userId: route.userId,
        ...(msg.exitCode !== null ? { exitCode: msg.exitCode } : {}),
        ...(msg.reason ? { reason: msg.reason } : {}),
      });
      return true;
    }

    if (msg.type === MACHINE_TERMINAL_MSG.ERROR) {
      if (route.state === 'opening' || route.state === 'closing' || msg.code === MACHINE_TERMINAL_ERROR.NOT_FOUND) {
        this.clearRouteTimer(route);
        this.sessions.delete(terminalId);
      }
      this.hooks.sendBrowser(route.socket, msg as unknown as Record<string, unknown>);
      this.audit('machine_terminal.daemon_error', {
        terminalId,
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
    if (this.sessions.has(msg.terminalId)) {
      this.sendError(
        socket,
        msg.terminalId,
        MACHINE_TERMINAL_ERROR.DUPLICATE_TERMINAL_ID,
        'terminal session already exists',
        msg.requestId,
      );
      return;
    }
    if (this.sessions.size >= MACHINE_TERMINAL_LIMITS.MAX_CONCURRENT_SESSIONS) {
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
    const route: MachineTerminalSessionRoute = {
      terminalId: msg.terminalId,
      userId,
      socket,
      daemonGeneration: generation,
      state: 'authorizing',
      shell: msg.shell ?? 'default',
    };
    this.sessions.set(msg.terminalId, route);

    let decision: MachineTerminalAdmissionOutcome;
    try {
      decision = await this.evaluateOpenAccess(userId, msg);
    } catch (err) {
      logger.warn({ err, serverId: this.hooks.serverId(), userId }, 'Terminal open access gate failed');
      decision = { allowed: false, code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN };
    }

    const current = this.sessions.get(msg.terminalId);
    if (current !== route) {
      // Closed/dropped during async DB admission check.
      return;
    }
    if (!decision.allowed) {
      this.sessions.delete(msg.terminalId);
      this.audit('machine_terminal.open_denied', {
        terminalId: msg.terminalId,
        userId,
        code: decision.code,
      });
      this.sendError(socket, msg.terminalId, decision.code, 'terminal access denied', msg.requestId);
      return;
    }

    if (!this.hooks.daemonAvailable() || this.hooks.daemonGeneration() !== generation) {
      this.sessions.delete(msg.terminalId);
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
    const sent = this.hooks.sendDaemon(msg as unknown as Record<string, unknown>, generation);
    if (!sent) {
      this.sessions.delete(msg.terminalId);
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
      terminalId: msg.terminalId,
      userId,
      shell: route.shell,
      cols: msg.cols,
      rows: msg.rows,
    });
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

  private terminateRoutesWhere(
    pred: (route: MachineTerminalSessionRoute) => boolean,
    reason: MachineTerminalErrorCode | string,
  ): void {
    for (const route of [...this.sessions.values()]) {
      if (!pred(route)) continue;
      this.revokeRoute(route, reason);
    }
  }

  private revokeRoute(
    route: MachineTerminalSessionRoute,
    reason: MachineTerminalErrorCode | string,
  ): void {
    const prevState = route.state;
    this.clearRouteTimer(route);
    this.sessions.delete(route.terminalId);
    if (prevState === 'opening' || prevState === 'active') {
      this.hooks.sendDaemon(
        {
          type: MACHINE_TERMINAL_MSG.CLOSE,
          terminalId: route.terminalId,
          reason: String(reason),
        },
        route.daemonGeneration,
      );
    }
    if (reason === MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED) {
      this.hooks.sendBrowser(route.socket, {
        type: MACHINE_TERMINAL_MSG.EXIT,
        terminalId: route.terminalId,
        exitCode: null,
        reason,
      });
    } else {
      this.sendError(route.socket, route.terminalId, reason, 'terminal session terminated');
    }
    this.audit('machine_terminal.revoked', {
      terminalId: route.terminalId,
      userId: route.userId,
      reason: String(reason),
    });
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
