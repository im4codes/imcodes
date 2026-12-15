import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type WebSocket from 'ws';
import type { Database } from '../db/client.js';
import {
  hasMachineGroupInvalidationRuntime,
  machineGroupInvalidationReady,
  machineGroupInvalidationRevision,
  readMachineGroupInvalidationRevisionTx,
} from '../services/machine-group-invalidation.js';
import {
  canOperateControlledMachine,
  resolveRemoteDesktopHostAccess,
  type ControlledMachineAccessRow,
} from '../share/machine-access.js';
import {
  NODE_ROLE,
  type MachineAccessRole,
} from '../../../shared/remote-exec.js';
import { resolveEffectivePresenceState } from '../util/presence-route.js';
import { validateControlledNodeCapabilities } from '../../../shared/controlled-node-capabilities.js';
import {
  controlledNodeOsForRemoteDesktopPlatform,
  isRemoteDesktopSupportedControlledNodeOs,
  resolveRemoteDesktopSessionProfile,
} from '../../../shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_AUDIT_EVENT,
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_ERROR,
  REMOTE_DESKTOP_LIMITS,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_MODE_REASON,
  REMOTE_DESKTOP_ROUTE,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_TERMINAL_REASON,
  isRemoteDesktopEndOfCandidates,
  validateRemoteDesktopActiveRoutes,
  validateRemoteDesktopBrowserMessage,
  validateRemoteDesktopDaemonMessage,
  type RemoteDesktopActiveRouteSummary,
  type RemoteDesktopBrowserMessage,
  type RemoteDesktopAccessMode,
  type RemoteDesktopResume,
  type RemoteDesktopStart,
  type RemoteDesktopTerminalReason,
  type RemoteDesktopRoute as RemoteDesktopConnectionRoute,
} from '../../../shared/remote-desktop.js';
import { TURN_SERVICE_DEFAULTS } from '../../../shared/turn-service.js';
import {
  REMOTE_DESKTOP_ACTOR_SOURCE,
  REMOTE_DESKTOP_LINK_LIMITS,
  REMOTE_DESKTOP_OUTBOX_AUTHORITY_KIND,
  REMOTE_DESKTOP_OUTBOX_EFFECT,
  REMOTE_DESKTOP_PRIVACY_LIMITS,
  isRemoteDesktopActorRenewable,
  type RemoteDesktopActor,
  type RemoteDesktopBootstrapProof,
  type RemoteDesktopOutboxEvent,
  REMOTE_DESKTOP_RELAY_CAP_CAPABILITY,
} from '../../../shared/remote-desktop-access.js';
import type { RemoteDesktopGuestOutboxAuthorityMatch } from '../services/remote-desktop-guest-outbox-worker.js';
import type { TurnIceServerAuthority } from './turn-credentials.js';
import { resolveHostIdForServer } from '../services/remote-desktop-host-identity.js';
import { armNodePasswordFlashRecoveryTx } from '../services/remote-desktop-unattended-password.js';
import {
  PrivacyBarrierError,
  PRIVACY_REFUSAL,
  activateShieldedRouteReplacements,
  activateRouteTx,
  admitAccountRouteTx,
  allocateRemoteDesktopRouteGeneration,
  closeRouteTx,
  getPrivacyState,
  joinShieldedRoute,
  reserveRouteTx,
} from '../services/remote-desktop-management-privacy.js';

/** Why an access row does not permit remote desktop; see `accessFault`. */
type RemoteDesktopAccessFault =
  | 'denied'
  | 'exec_disabled'
  | 'unsupported_platform'
  | 'offline'
  | 'capability';

type AccessResolver = (
  db: Database,
  userId: string,
  serverId: string,
  now: number,
) => Promise<ControlledMachineAccessRow | null>;

export interface RemoteDesktopIceServerRequestContext {
  userId: string;
  serverId: string;
  sessionId?: string;
  routeMode?: RemoteDesktopAccessMode;
  clientIp?: string;
}

export interface RemoteDesktopIceRelayLifecycleEvent {
  kind: 'route_connected' | 'route_released';
  userId: string;
  serverId: string;
  sessionId: string;
  pathKind?: 'direct' | 'relay' | 'unknown';
  routeGeneration?: number;
  reason?: string;
}

export interface RemoteDesktopRouterHooks {
  serverId(): string;
  database(): Database | null;
  daemonAvailable(): boolean;
  daemonSupportsRemoteDesktop(): boolean;
  /** Capabilities advertised by the authenticated daemon generation, when consumed by this router version. */
  daemonRemoteDesktopCapabilities?(): readonly string[];
  featureEnabled?(): boolean;
  daemonGeneration(): number;
  allocateRouteGeneration?(db: Database): Promise<number>;
  iceServers(
    userId: string,
    context?: RemoteDesktopIceServerRequestContext,
  ): Promise<TurnIceServerAuthority> | TurnIceServerAuthority;
  onIceRelayEvent?(event: RemoteDesktopIceRelayLifecycleEvent): Promise<void> | void;
  sendDaemon(message: Record<string, unknown>, generation: number): boolean;
  sendBrowser(socket: WebSocket, message: Record<string, unknown>): void;
  resolveAccess?: AccessResolver;
  redeemGuestBootstrap?(input: {
    proof: RemoteDesktopBootstrapProof;
    routeGeneration: number;
    clientIp: string;
    now: number;
  }): Promise<{
    actor: RemoteDesktopActor;
    sessionId: string;
    routeGeneration: number;
    registryAuthority: RemoteDesktopRouteRegistryIdentity['authority'];
  } | null>;
  resolveGuestActor?(actor: RemoteDesktopActor, now: number): Promise<RemoteDesktopActor | null>;
  resolveActiveGuestRouteForResume?(input: {
    sessionId: string;
    now: number;
  }): Promise<{
    actor: RemoteDesktopActor;
    principalId: string;
    registryIdentity: RemoteDesktopRouteRegistryIdentity;
  } | null>;
  requestAttendedConsent?(input: {
    actor: RemoteDesktopActor;
    sessionId: string;
    routeGeneration: number;
    daemonGeneration: number;
    mode: RemoteDesktopAccessMode;
  }): Promise<boolean | 'approved' | 'denied' | 'timeout' | 'cancelled' | 'unavailable'>;
  cancelPendingGuestConsent?(
    actor: RemoteDesktopActor,
    cause: 'browser_disconnect' | 'authority_revoked' | 'privacy_epoch',
  ): Promise<void>;
  cancelHostAttendedConsents?(hostId: string): Promise<void>;
  /** True only when PREPARE+routeGeneration is guaranteed to create a
   * default-shielded route that cannot emit ordinary capture before the exact
   * management-privacy ACK. */
  supportsDefaultShieldedRoute?(): boolean;
  routeRegistry?: RemoteDesktopRouteRegistry;
  audit?(event: string, fields: Readonly<Record<string, string | number | boolean>>): void;
  /**
   * The node's built-in auto unlock succeeded for this route. Called at most
   * once per route (one logical connection), however often the worker repeats
   * it, across browser resume and daemon replacement of the same route.
   */
  autoUnlockSucceeded?(event: RemoteDesktopAutoUnlockEvent): void;
  /** Fired when active routes + pending guest admissions drop from > 0 to 0. */
  onIdle?(): void;
  now?(): number;
}

export interface RemoteDesktopAutoUnlockEvent {
  serverId: string;
  /** The route id: stable for one logical connection. */
  sessionId: string;
  actor: RemoteDesktopActor;
  userId?: string;
}

export interface RemoteDesktopRouteRegistryIdentity {
  hostId: string;
  routeGeneration: number;
  guestSessionId?: string;
  authority:
    | { actorSource: typeof REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT }
    | {
      actorSource:
        | typeof REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK
        | typeof REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK;
      actorAuditId: string;
      authorityGeneration: number;
      expiryRevision: number;
      commitRevision: number;
    }
    | {
      actorSource: typeof REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD;
      actorAuditId: string;
      sessionAuditId: string;
      passwordGeneration: number;
    };
}

export interface RemoteDesktopRouteRegistry {
  reserve(db: Database, input: {
    serverId: string;
    routeId: string;
    routeGeneration: number;
    now: number;
  }): Promise<RemoteDesktopRouteRegistryIdentity>;
  activate(db: Database, input: RemoteDesktopRouteRegistryIdentity & {
    routeId: string;
    now: number;
  }): Promise<void>;
  admitAccountRoute?(db: Database, input: {
    serverId: string;
    routeId: string;
    routeGeneration?: number;
    expectedGroupRevision?: number;
    now: number;
  }): Promise<RemoteDesktopRouteRegistryIdentity>;
  close(db: Database, input: RemoteDesktopRouteRegistryIdentity & {
    routeId: string;
    now: number;
    revokeFlashRecovery?: boolean;
  }): Promise<void>;
}

class AccountAdmissionStaleError extends Error {
  constructor() {
    super('account_admission_stale');
    this.name = 'AccountAdmissionStaleError';
  }
}

function isAccountAccessExpired(access: ControlledMachineAccessRow | null, now: number): boolean {
  if (!access) return true;
  return access.access_role !== 'owner'
    && access.access_expires_at !== null
    && (typeof access.access_expires_at !== 'number'
      || !Number.isSafeInteger(access.access_expires_at)
      || access.access_expires_at <= now);
}

export const postgresRouteRegistry: RemoteDesktopRouteRegistry = {
  reserve: (db, input) => db.transaction(async (tx) => {
    const hostId = await resolveHostIdForServer(tx, input.serverId);
    if (!hostId) throw new Error('remote_desktop_host_unmapped');
    await reserveRouteTx(tx, {
      hostId,
      routeId: input.routeId,
      routeGeneration: input.routeGeneration,
      actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT,
      executionServerId: input.serverId,
      now: input.now,
    });
    return {
      hostId,
      routeGeneration: input.routeGeneration,
      authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
    };
  }),
  activate: (db, input) => db.transaction(async (tx) => {
    await activateRouteTx(tx, input);
    if (input.guestSessionId) {
      await tx.execute(
        `UPDATE remote_desktop_guest_sessions
            SET state = 'active', connected_at = COALESCE(connected_at, $2), updated_at = $2
          WHERE id = $1 AND state = 'admitting'`,
        [input.guestSessionId, input.now],
      );
    }
  }),
  admitAccountRoute: (db, input) => {
    const checkRevision = hasMachineGroupInvalidationRuntime(db) ? input.expectedGroupRevision : undefined;
    return db.transaction(async (tx) => {
      const hostId = await resolveHostIdForServer(tx, input.serverId);
      if (!hostId) throw new Error('remote_desktop_host_unmapped');
      const routeGeneration = await admitAccountRouteTx(tx, {
        hostId,
        routeId: input.routeId,
        routeGeneration: input.routeGeneration,
        executionServerId: input.serverId,
        now: input.now,
        // Check revision AFTER acquiring the privacy row lock (with FOR SHARE)
        // so cross-pod revokes landing while waiting on privacy lock abort this TX.
        beforeInsertTx: checkRevision === undefined ? undefined : async () => {
          const currentRevision = await readMachineGroupInvalidationRevisionTx(tx);
          if (currentRevision !== checkRevision) {
            throw new AccountAdmissionStaleError();
          }
        },
      });
      return {
        hostId,
        routeGeneration,
        authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
      };
    });
  },
  close: (db, input) => db.transaction(async (tx) => {
    await closeRouteTx(tx, input);
    if (input.guestSessionId) {
      await tx.execute(
        `UPDATE remote_desktop_guest_sessions
            SET state = 'closed', route_id = NULL, route_generation = NULL,
                closed_at = $2, updated_at = $2
          WHERE id = $1 AND state <> 'closed'`,
        [input.guestSessionId, input.now],
      );
    }
    if (input.authority.actorSource === REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD) {
      await armNodePasswordFlashRecoveryTx(tx, {
        hostId: input.hostId,
        passwordGeneration: input.authority.passwordGeneration,
        now: input.now,
        revoke: input.revokeFlashRecovery,
      });
    }
  }),
};

interface RemoteDesktopRoute {
  requestId: string;
  sessionId: string;
  socket: WebSocket;
  actor: RemoteDesktopActor;
  principalId: string;
  userId?: string;
  accessRole?: MachineAccessRole;
  daemonGeneration: number;
  daemonSuspended: boolean;
  browserDetached: boolean;
  rawCapability?: string;
  capabilityHash: Buffer;
  createdAt: number;
  expiresAt: number;
  leaseExpiresAt: number;
  mode: RemoteDesktopAccessMode;
  inputEpoch: number;
  reconnectAttempt: number;
  state: string;
  statusReceived: boolean;
  workerInputEnabled: boolean;
  auditedInputEnabled: boolean;
  connectionRoute?: RemoteDesktopConnectionRoute;
  selectedDisplayId?: string;
  layoutRevision?: number;
  browserIceCandidates: number;
  daemonIceCandidates: number;
  signalWindowStartedAt: number;
  signalWindowCount: number;
  modeWindowStartedAt: number;
  modeWindowCount: number;
  offerCount: number;
  answerCount: number;
  revalidationPromise: Promise<void> | null;
  registryIdentity: RemoteDesktopRouteRegistryIdentity;
  registryCloseStarted: boolean;
  revokeFlashRecovery?: boolean;
  negotiationTimer: ReturnType<typeof setTimeout>;
  absoluteTimer: ReturnType<typeof setTimeout>;
  leaseTimer: ReturnType<typeof setTimeout>;
  renewalTimer: ReturnType<typeof setInterval>;
  browserReconnectTimer: ReturnType<typeof setTimeout> | null;
  autoUnlockNotified: boolean;
  lastReportedConnectedPathKind?: 'direct' | 'relay';
  releaseEventEmitted: boolean;
}

interface PendingGuestAdmission {
  actor: RemoteDesktopActor;
  sessionId: string;
  registryIdentity: RemoteDesktopRouteRegistryIdentity;
  daemonGeneration: number;
  stage: 'awaiting_start' | 'authorizing' | 'awaiting_consent';
  expiresAt: number;
  admissionTimer: ReturnType<typeof setTimeout> | null;
  clientIp?: string;
}

interface ReattachableRouteEntry {
  summary: RemoteDesktopActiveRouteSummary;
  capabilityHash: Buffer;
  daemonGeneration: number;
  expiresAt: number;
  leaseExpiresAt: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  terminating?: boolean;
}

export interface RemoteDesktopRouterStats {
  active: number;
  controlling: number;
  admitted: number;
  rejected: number;
  dropped: number;
  terminated: number;
}

export interface RemoteDesktopSessionSummary {
  sessionId: string;
  mode: RemoteDesktopAccessMode;
  inputEpoch: number;
  state: string;
  createdAt: number;
  expiresAt: number;
  leaseExpiresAt: number;
  selectedDisplayId?: string;
  layoutRevision?: number;
}

export type RemoteDesktopOutboxApplyResult =
  | { status: 'applied' }
  | { status: 'duplicate' }
  | { status: 'not_owner' };

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;

function hashCapability(capability: string): Buffer {
  return createHash('sha256').update(capability, 'utf8').digest();
}

function capabilityMatches(route: RemoteDesktopRoute, capability: string): boolean {
  const actual = hashCapability(capability);
  return actual.length === route.capabilityHash.length
    && timingSafeEqual(actual, route.capabilityHash);
}

function mintOpaque(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

function unwrapDaemonTransportSequence(message: unknown): unknown {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
  const record = message as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, 'seq')) return message;
  if (!Number.isSafeInteger(record.seq) || (record.seq as number) <= 0) return message;
  const { seq: _sequence, ...payload } = record;
  return payload;
}

/**
 * Per-controlled-machine, in-memory authorization and signaling registry.
 * Media and input never traverse this class: after ICE/DTLS connects they flow
 * browser ↔ worker over SRTP/SCTP (direct first, TURN only as fallback).
 */
export class RemoteDesktopRouter {
  private readonly routesBySession = new Map<string, RemoteDesktopRoute>();
  private readonly sessionByRequest = new Map<string, string>();
  private readonly reattachableRoutes = new Map<string, ReattachableRouteEntry>();
  private readonly capabilityKey = randomBytes(32);
  private readonly startsBySocket = new Map<WebSocket, number[]>();
  private readonly startsByUser = new Map<string, number[]>();
  private readonly pendingGuestBySocket = new Map<WebSocket, PendingGuestAdmission>();
  private readonly guestPrincipalBySocket = new Map<WebSocket, string>();
  private machineStarts: number[] = [];
  private machineSignalWindowStartedAt = 0;
  private machineSignalWindowCount = 0;
  private auditWindowStartedAt = 0;
  private auditWindowCount = 0;
  private admissionQueue: Promise<void> = Promise.resolve();
  private authorizationEpoch = 0;
  private readonly socketDisconnectEpoch = new WeakMap<WebSocket, number>();
  private resumeAttemptSeq = 0;
  private readonly latestResumeSeqBySession = new Map<string, number>();
  private readonly routeRegistry: RemoteDesktopRouteRegistry;
  private counters: Omit<RemoteDesktopRouterStats, 'active' | 'controlling'> = {
    admitted: 0,
    rejected: 0,
    dropped: 0,
    terminated: 0,
  };

  constructor(private readonly hooks: RemoteDesktopRouterHooks) {
    this.routeRegistry = hooks.routeRegistry ?? postgresRouteRegistry;
  }

  /** Control, unless the node's own v3 profile says it cannot take input. */
  private admittedMode(): typeof REMOTE_DESKTOP_ACCESS_MODE[keyof typeof REMOTE_DESKTOP_ACCESS_MODE] {
    const profile = resolveRemoteDesktopSessionProfile(this.hooks.daemonRemoteDesktopCapabilities?.());
    return profile?.kind === 'common_v3' && !profile.input
      ? REMOTE_DESKTOP_ACCESS_MODE.VIEW
      : REMOTE_DESKTOP_ACCESS_MODE.CONTROL;
  }

  /** Explicit viewers are read-only; owner and participants are controllers. */
  private accessModeCeiling(access: ControlledMachineAccessRow): typeof REMOTE_DESKTOP_ACCESS_MODE[keyof typeof REMOTE_DESKTOP_ACCESS_MODE] {
    return access.access_role === 'viewer'
      ? REMOTE_DESKTOP_ACCESS_MODE.VIEW
      : REMOTE_DESKTOP_ACCESS_MODE.CONTROL;
  }

  handlesType(type: unknown): boolean {
    return typeof type === 'string' && type.startsWith('remote_desktop.');
  }

  hasActiveSessions(): boolean {
    if (this.routesBySession.size > 0) return true;
    const now = this.now();
    const generation = this.hooks.daemonGeneration();
    for (const pending of this.pendingGuestBySocket.values()) {
      const genOk = pending.daemonGeneration === undefined || pending.daemonGeneration === generation;
      const expiryOk = pending.expiresAt === undefined || pending.expiresAt > now;
      if (genOk && expiryOk) return true;
    }
    for (const entry of this.reattachableRoutes.values()) {
      if (
        entry.daemonGeneration === generation
        && entry.expiresAt > now
        && entry.leaseExpiresAt > now
      ) {
        return true;
      }
    }
    return false;
  }

  private clearPendingGuestTimer(pending: PendingGuestAdmission): void {
    if (pending.admissionTimer) {
      clearTimeout(pending.admissionTimer);
      pending.admissionTimer = null;
    }
  }

  private clearReattachableEntry(sessionId: string, entry: ReattachableRouteEntry): void {
    if (this.reattachableRoutes.get(sessionId) !== entry) return;
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    entry.capabilityHash.fill(0);
    this.reattachableRoutes.delete(sessionId);
  }

  private expirePendingGuest(socket: WebSocket, pending: PendingGuestAdmission): void {
    if (this.pendingGuestBySocket.get(socket) !== pending) return;
    pending.admissionTimer = null;
    this.pendingGuestBySocket.delete(socket);
    this.closePendingGuest(
      pending,
      pending.stage === 'awaiting_consent' ? 'browser_disconnect' : undefined,
    );
    this.sendError(socket, mintOpaque(16), REMOTE_DESKTOP_ERROR.NEGOTIATION_TIMEOUT, false);
    try { socket.close(1008, 'negotiation_timeout'); } catch { /* already closed/test double */ }
    if (!this.hasActiveSessions()) {
      this.hooks.onIdle?.();
    }
  }

  private notifyIdleIfNeeded(wasActive: boolean): void {
    if (wasActive && !this.hasActiveSessions()) {
      this.hooks.onIdle?.();
    }
  }

  stats(): RemoteDesktopRouterStats {
    return {
      active: this.routesBySession.size,
      controlling: [...this.routesBySession.values()].filter((route) => (
        !route.browserDetached && route.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
      )).length,
      ...this.counters,
    };
  }

  async handleBrowser(socket: WebSocket, userId: string, message: unknown): Promise<boolean> {
    if (!this.handlesType((message as { type?: unknown } | null)?.type)) return false;
    const parsed = validateRemoteDesktopBrowserMessage(message);
    if (!parsed.ok) {
      const candidate = (message as { requestId?: unknown } | null)?.requestId;
      const requestId = typeof candidate === 'string' && REQUEST_ID_RE.test(candidate)
        ? candidate
        : mintOpaque(16);
      this.counters.rejected++;
      this.sendError(socket, requestId, REMOTE_DESKTOP_ERROR.INVALID_REQUEST, false);
      return true;
    }

    if (parsed.value.type === REMOTE_DESKTOP_MSG.START) {
      const operation = this.admissionQueue.then(() => this.authorize(socket, userId, parsed.value as RemoteDesktopStart));
      this.admissionQueue = operation.catch(() => {});
      await operation;
      return true;
    }

    if (parsed.value.type === REMOTE_DESKTOP_MSG.RESUME) {
      await this.resumeRoute(socket, `account:${userId}`, parsed.value);
      return true;
    }

    await this.forwardBrowserSignal(socket, `account:${userId}`, parsed.value);
    return true;
  }

  async redeemGuestBootstrap(
    socket: WebSocket,
    proof: RemoteDesktopBootstrapProof,
    clientIp = '0.0.0.0',
  ): Promise<boolean> {
    if (this.pendingGuestBySocket.has(socket) || !this.hooks.redeemGuestBootstrap) return false;
    const daemonGeneration = this.hooks.daemonGeneration();
    if (!this.hooks.daemonAvailable() || !this.hooks.daemonSupportsRemoteDesktop()) return false;
    const db = this.hooks.database();
    if (!db) return false;
    const routeGeneration = await this.allocateRouteGeneration(db).catch(() => null);
    if (routeGeneration === null) return false;
    const redeemed = await this.hooks.redeemGuestBootstrap({
      proof,
      routeGeneration,
      clientIp,
      now: this.now(),
    }).catch(() => null);
    if (!redeemed || redeemed.routeGeneration !== routeGeneration
      || redeemed.actor.endpointGeneration !== daemonGeneration
      || daemonGeneration !== this.hooks.daemonGeneration()) return false;
    const now = this.now();
    const boundedTtlMs = REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS;
    const admissionTtlMs = redeemed.actor.expiresAt > 0
      ? Math.max(1, Math.min(boundedTtlMs, redeemed.actor.expiresAt - now))
      : boundedTtlMs;
    const pending: PendingGuestAdmission = {
      actor: redeemed.actor,
      sessionId: redeemed.sessionId,
      registryIdentity: {
        hostId: redeemed.actor.hostId,
        routeGeneration: redeemed.routeGeneration,
        guestSessionId: redeemed.sessionId,
        authority: redeemed.registryAuthority,
      },
      daemonGeneration,
      stage: 'awaiting_start',
      expiresAt: now + admissionTtlMs,
      admissionTimer: null,
      clientIp,
    };
    pending.admissionTimer = setTimeout(() => {
      this.expirePendingGuest(socket, pending);
    }, admissionTtlMs);
    pending.admissionTimer.unref?.();
    this.pendingGuestBySocket.set(socket, pending);
    return true;
  }

  async handleGuestBrowser(socket: WebSocket, message: unknown): Promise<boolean> {
    if (!this.handlesType((message as { type?: unknown } | null)?.type)) return false;
    const parsed = validateRemoteDesktopBrowserMessage(message);
    if (!parsed.ok) {
      this.counters.rejected++;
      return true;
    }
    const pending = this.pendingGuestBySocket.get(socket);
    if (parsed.value.type === REMOTE_DESKTOP_MSG.START) {
      if (!pending) return true;
      const operation = this.admissionQueue.then(() => (
        this.authorizeGuest(socket, pending, parsed.value as RemoteDesktopStart)
      ));
      this.admissionQueue = operation.catch(() => {});
      await operation;
      return true;
    }
    if (parsed.value.type === REMOTE_DESKTOP_MSG.RESUME) {
      const route = this.routesBySession.get(parsed.value.sessionId);
      if (!route || route.actor.source === REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT) return true;
      this.guestPrincipalBySocket.set(socket, route.principalId);
      await this.resumeRoute(socket, route.principalId, parsed.value);
      return true;
    }
    await this.forwardBrowserSignal(socket, this.guestPrincipalBySocket.get(socket) ?? '', parsed.value);
    return true;
  }

  /** First-frame guest resume for a ticket-less replacement signaling socket. */
  async resumeGuestBrowser(socket: WebSocket, message: unknown): Promise<boolean> {
    const parsed = validateRemoteDesktopBrowserMessage(message);
    if (!parsed.ok || parsed.value.type !== REMOTE_DESKTOP_MSG.RESUME) return false;
    const route = this.routesBySession.get(parsed.value.sessionId);
    if (route) {
      if (route.actor.source === REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT) return false;
      this.guestPrincipalBySocket.set(socket, route.principalId);
      return this.resumeRoute(socket, route.principalId, parsed.value);
    }
    const resumed = await this.resumeRoute(socket, '', parsed.value);
    if (!resumed) return false;
    const reattached = this.routesBySession.get(parsed.value.sessionId);
    if (!reattached || reattached.actor.source === REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT) return false;
    this.guestPrincipalBySocket.set(socket, reattached.principalId);
    return true;
  }

  registerReattachableRoutes(
    routes: readonly RemoteDesktopActiveRouteSummary[],
    daemonGeneration: number,
  ): void {
    const wasActive = this.hasActiveSessions();
    const now = this.now();
    for (const [sessionId, entry] of [...this.reattachableRoutes.entries()]) {
      if (entry.daemonGeneration !== daemonGeneration || entry.expiresAt <= now || entry.leaseExpiresAt <= now) {
        this.clearReattachableEntry(sessionId, entry);
      }
    }
    for (const summary of routes) {
      const expiresAt = Math.min(summary.expiresAt, now + REMOTE_DESKTOP_LIMITS.ABSOLUTE_LIFETIME_MS);
      const leaseExpiresAt = Math.min(summary.leaseExpiresAt, now + REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS, expiresAt);
      if (expiresAt <= now || leaseExpiresAt <= now) continue;
      const existing = this.reattachableRoutes.get(summary.sessionId);
      if (
        existing
        && existing.terminating
        && existing.daemonGeneration === daemonGeneration
        && existing.summary.requestId === summary.requestId
      ) {
        this.hooks.sendDaemon({
          type: REMOTE_DESKTOP_MSG.STOP,
          requestId: existing.summary.requestId,
          sessionId: existing.summary.sessionId,
          capability: existing.summary.capability,
        }, existing.daemonGeneration);
        continue;
      }
      if (existing) this.clearReattachableEntry(summary.sessionId, existing);
      const ttlMs = Math.max(1, Math.min(expiresAt, leaseExpiresAt) - now);
      const entry: ReattachableRouteEntry = {
        summary,
        capabilityHash: hashCapability(summary.capability),
        daemonGeneration,
        expiresAt,
        leaseExpiresAt,
        expiryTimer: null,
      };
      entry.expiryTimer = setTimeout(() => {
        if (this.reattachableRoutes.get(summary.sessionId) !== entry) return;
        this.clearReattachableEntry(summary.sessionId, entry);
        if (!this.hasActiveSessions()) {
          this.hooks.onIdle?.();
        }
      }, ttlMs);
      entry.expiryTimer.unref?.();
      this.reattachableRoutes.set(summary.sessionId, entry);
    }
    this.notifyIdleIfNeeded(wasActive);
  }

  handleDaemon(message: unknown, daemonGeneration: number): boolean {
    if (!this.handlesType((message as { type?: unknown } | null)?.type)) return false;
    const payload = unwrapDaemonTransportSequence(message);
    if ((payload as { type?: unknown } | null)?.type === REMOTE_DESKTOP_MSG.ACTIVE_ROUTES) {
      const activeParsed = validateRemoteDesktopActiveRoutes(payload);
      if (!activeParsed.ok) {
        this.counters.dropped++;
        return true;
      }
      this.registerReattachableRoutes(activeParsed.value.routes, daemonGeneration);
      return true;
    }
    const parsed = validateRemoteDesktopDaemonMessage(payload);
    if (!parsed.ok) {
      const record = message && typeof message === 'object' && !Array.isArray(message)
        ? message as Record<string, unknown>
        : null;
      const route = this.findRoute(record?.requestId, record?.sessionId);
      if (route?.daemonGeneration === daemonGeneration) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR, true);
      } else {
        this.counters.dropped++;
      }
      return true;
    }

    const route = this.routesBySession.get(parsed.value.sessionId);
    if (!route) {
      if (parsed.value.type === REMOTE_DESKTOP_MSG.TERMINAL) {
        const pending = this.reattachableRoutes.get(parsed.value.sessionId);
        const offeredHash = hashCapability(parsed.value.capability);
        if (
          pending
          && pending.daemonGeneration === daemonGeneration
          && pending.summary.requestId === parsed.value.requestId
          && offeredHash.length === pending.capabilityHash.length
          && timingSafeEqual(offeredHash, pending.capabilityHash)
        ) {
          this.clearReattachableEntry(parsed.value.sessionId, pending);
          if (!this.hasActiveSessions()) {
            this.hooks.onIdle?.();
          }
          return true;
        }
      }
      this.counters.dropped++;
      return true;
    }
    if (route.requestId !== parsed.value.requestId
      || route.daemonGeneration !== daemonGeneration
      || route.daemonSuspended
      || !capabilityMatches(route, parsed.value.capability)
      || route.expiresAt <= this.now()) {
      this.counters.dropped++;
      return true;
    }
    if (!this.consumeSignalBudget(route)) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR, true);
      return true;
    }

    if (parsed.value.type === REMOTE_DESKTOP_MSG.MODE_STATE) {
      if (parsed.value.mode !== route.mode || parsed.value.inputEpoch !== route.inputEpoch) {
        this.counters.dropped++;
        return true;
      }
    }

    let outbound = parsed.value as unknown as Record<string, unknown>;
    if (parsed.value.type === REMOTE_DESKTOP_MSG.ANSWER) {
      if (route.answerCount >= route.offerCount) {
        this.counters.dropped++;
        return true;
      }
      route.answerCount++;
    } else if (parsed.value.type === REMOTE_DESKTOP_MSG.ICE) {
      if (isRemoteDesktopEndOfCandidates(parsed.value.candidate)) {
        // Same marker, same reasoning, in the other direction.
        this.counters.dropped++;
        return true;
      }
      route.daemonIceCandidates++;
      if (route.daemonIceCandidates > REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR, true);
        return true;
      }
    } else if (parsed.value.type === REMOTE_DESKTOP_MSG.STATUS) {
      if (parsed.value.mode !== route.mode || parsed.value.inputEpoch !== route.inputEpoch) {
        this.counters.dropped++;
        return true;
      }
      const previousState = route.state;
      const transportState = parsed.value.state === REMOTE_DESKTOP_STATE.DIRECT
        || parsed.value.state === REMOTE_DESKTOP_STATE.RELAYED;
      const connectionReady = transportState
        && parsed.value.peerConnected === true
        && parsed.value.dataChannelsReady === true
        && parsed.value.mediaStarted === true
        && parsed.value.firstFramePresented === true;
      // Candidate-pair selection is useful route diagnostics, but it is not a
      // connected session. Keep the timeout armed until native PC, all data
      // channels, outbound media, and browser frame presentation agree.
      route.state = transportState && !connectionReady
        ? REMOTE_DESKTOP_STATE.CONNECTING
        : parsed.value.state;
      route.statusReceived = true;
      route.workerInputEnabled = !route.browserDetached && parsed.value.inputEnabled;
      route.connectionRoute = parsed.value.route;
      if (parsed.value.selectedDisplayId !== undefined
        && parsed.value.layoutRevision !== undefined) {
        const monitorChanged = route.selectedDisplayId !== undefined
          && (route.selectedDisplayId !== parsed.value.selectedDisplayId
            || route.layoutRevision !== parsed.value.layoutRevision);
        route.selectedDisplayId = parsed.value.selectedDisplayId;
        route.layoutRevision = parsed.value.layoutRevision;
        if (monitorChanged) {
          this.audit(REMOTE_DESKTOP_AUDIT_EVENT.DISPLAY_CHANGED, route, {
            selectedDisplayId: parsed.value.selectedDisplayId,
            layoutRevision: parsed.value.layoutRevision,
          });
        }
      }
      const effectiveInputEnabled = route.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
        && route.workerInputEnabled;
      if (effectiveInputEnabled !== route.auditedInputEnabled) {
        route.auditedInputEnabled = effectiveInputEnabled;
        this.audit(REMOTE_DESKTOP_AUDIT_EVENT.INPUT_ENABLED, route, {
          enabled: effectiveInputEnabled,
          inputEpoch: route.inputEpoch,
        });
      }
      if (parsed.value.autoUnlockSucceeded === true && !route.autoUnlockNotified) {
        route.autoUnlockNotified = true;
        this.audit(REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED, route, {});
        try {
          this.hooks.autoUnlockSucceeded?.({
            serverId: this.hooks.serverId(),
            sessionId: route.sessionId,
            actor: route.actor,
            ...(route.userId ? { userId: route.userId } : {}),
          });
        } catch {
          // Notification is best effort and never affects the session.
        }
      }
      const stats = this.stats();
      // Aggregate collaboration counts come from the Server registry rather
      // than a potentially compromised worker. They remain metadata-only.
      outbound = {
        ...parsed.value,
        state: route.state,
        viewerCount: stats.active,
        controllerCount: stats.controlling,
      };
      if (connectionReady) {
        clearTimeout(route.negotiationTimer);
        const pathKind: 'direct' | 'relay' =
          route.state === REMOTE_DESKTOP_STATE.RELAYED || parsed.value.route === REMOTE_DESKTOP_ROUTE.RELAY
            ? 'relay'
            : 'direct';
        if (previousState !== route.state) {
          this.audit(REMOTE_DESKTOP_AUDIT_EVENT.CONNECTED, route, {
            relayed: route.state === REMOTE_DESKTOP_STATE.RELAYED,
            route: parsed.value.route ?? pathKind,
            browserIceCandidates: route.browserIceCandidates,
            daemonIceCandidates: route.daemonIceCandidates,
            peerConnected: true,
            dataChannelsReady: true,
            mediaStarted: true,
            firstFramePresented: true,
          });
        }
        if (route.lastReportedConnectedPathKind !== pathKind) {
          route.lastReportedConnectedPathKind = pathKind;
          this.emitIceRelayEvent({
            kind: 'route_connected',
            userId: route.userId ?? route.actor.auditId,
            serverId: this.hooks.serverId(),
            sessionId: route.sessionId,
            pathKind,
            routeGeneration: route.registryIdentity.routeGeneration,
          });
        }
      }
    }

    if (!route.browserDetached) this.hooks.sendBrowser(route.socket, outbound);
    if (parsed.value.type === REMOTE_DESKTOP_MSG.STATUS) {
      this.publishCollaborationCounts(route.sessionId);
    }
    if (parsed.value.type === REMOTE_DESKTOP_MSG.TERMINAL) {
      if (parsed.value.reason === REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER) {
        void this.hooks.cancelHostAttendedConsents?.(route.actor.hostId).catch(() => {});
      }
      if (parsed.value.reason === REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER
        || parsed.value.reason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED
        || parsed.value.reason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED) {
        route.revokeFlashRecovery = true;
      }
      this.audit(
        parsed.value.reason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED
          ? REMOTE_DESKTOP_AUDIT_EVENT.REVOKED
          : REMOTE_DESKTOP_AUDIT_EVENT.STOPPED,
        route,
        { reason: parsed.value.reason },
      );
      this.deleteRoute(route, false, parsed.value.reason);
    }
    return true;
  }

  setDaemonGeneration(generation: number): void {
    let removedAny = false;
    for (const [sessionId, entry] of [...this.reattachableRoutes.entries()]) {
      if (entry.daemonGeneration !== generation) {
        this.clearReattachableEntry(sessionId, entry);
        removedAny = true;
      }
    }
    for (const [socket, pending] of [...this.pendingGuestBySocket.entries()]) {
      if (pending.daemonGeneration !== undefined && pending.daemonGeneration !== generation) {
        this.clearPendingGuestTimer(pending);
        this.pendingGuestBySocket.delete(socket);
        this.closePendingGuest(pending, 'authority_revoked');
        this.sendError(socket, mintOpaque(16), REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, false);
        try { socket.close(1008, 'daemon_replaced'); } catch { /* already closed/test double */ }
        removedAny = true;
      }
    }
    for (const route of [...this.routesBySession.values()]) {
      if (route.daemonGeneration !== generation) {
        // A replacement connection is not itself authority to revive a route.
        // Freeze it until post-auth durable reconciliation either completes a
        // real shield acknowledgement or terminates it fail closed.
        route.daemonSuspended = true;
      }
    }
    if (removedAny && !this.hasActiveSessions()) {
      this.hooks.onIdle?.();
    }
  }

  /** Keep old routes inert across a bounded daemon reconnect. */
  suspendDaemonGeneration(generation: number): void {
    const wasActive = this.hasActiveSessions();
    for (const [sessionId, entry] of [...this.reattachableRoutes.entries()]) {
      if (entry.daemonGeneration === generation) {
        this.clearReattachableEntry(sessionId, entry);
      }
    }
    for (const [socket, pending] of [...this.pendingGuestBySocket.entries()]) {
      if (pending.daemonGeneration === generation) {
        this.clearPendingGuestTimer(pending);
        this.pendingGuestBySocket.delete(socket);
        this.closePendingGuest(pending, 'browser_disconnect');
        this.sendError(socket, mintOpaque(16), REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, true);
        try { socket.close(1012, 'retry'); } catch { /* already closed/test double */ }
      }
    }
    for (const route of this.routesBySession.values()) {
      if (route.daemonGeneration === generation) route.daemonSuspended = true;
    }
    this.notifyIdleIfNeeded(wasActive);
  }

  /** Exact post-commit cancellation for pre-PREPARE rows removed by begin. */
  cancelPendingRoutes(hostId: string, routes: readonly { routeId: string; routeGeneration: number }[]): number {
    const wasActive = this.hasActiveSessions();
    const keys = new Set(routes.map((route) => `${route.routeId}#${route.routeGeneration}`));
    let cancelled = 0;
    let deletedRoute = false;
    for (const [socket, pending] of [...this.pendingGuestBySocket.entries()]) {
      const key = `${pending.sessionId}#${pending.registryIdentity.routeGeneration}`;
      if (pending.registryIdentity.hostId !== hostId || !keys.has(key)) continue;
      this.clearPendingGuestTimer(pending);
      this.pendingGuestBySocket.delete(socket);
      this.closePendingGuest(pending, 'privacy_epoch');
      this.sendError(socket, mintOpaque(16), REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, true);
      try { socket.close(1012, 'retry'); } catch { /* already closed/test double */ }
      cancelled++;
    }
    for (const route of [...this.routesBySession.values()]) {
      const key = `${route.sessionId}#${route.registryIdentity.routeGeneration}`;
      if (route.registryIdentity.hostId !== hostId || !keys.has(key)) continue;
      this.sendError(route.socket, route.requestId, REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, true);
      this.deleteRoute(route, false, 'cancelled');
      deletedRoute = true;
      cancelled++;
    }
    if (!deletedRoute) {
      this.notifyIdleIfNeeded(wasActive);
    }
    return cancelled;
  }

  /**
   * Rebind suspended in-memory routes to an authenticated replacement daemon.
   * Only a live, already-shielded epoch permits transparent recovery.  The
   * replacement PREPARE stays quarantined from the browser until the owning
   * Worker returns the exact new snapshot ACK; every other case terminates.
   */
  async reconcileDaemonReplacement(daemonGeneration: number): Promise<number> {
    const suspended = [...this.routesBySession.values()].filter((route) => (
      route.daemonSuspended && route.daemonGeneration !== daemonGeneration
    ));
    if (suspended.length === 0) return 0;

    let recovered = 0;
    const remaining: RemoteDesktopRoute[] = [];
    const now = this.now();
    const db = this.hooks.database();
    for (const route of suspended) {
      const pending = this.reattachableRoutes.get(route.sessionId);
      const capabilityActual = pending ? hashCapability(this.routeCapability(route)) : null;
      const matchesPending = Boolean(
        pending
        && capabilityActual
        && pending.daemonGeneration === daemonGeneration
        && pending.summary.requestId === route.requestId
        && capabilityActual.length === pending.capabilityHash.length
        && timingSafeEqual(capabilityActual, pending.capabilityHash)
        && route.expiresAt > now
        && route.leaseExpiresAt > now,
      );
      if (!matchesPending || !pending) {
        remaining.push(route);
        continue;
      }
      let privacyBlocked = false;
      if (db && typeof (db as Partial<Database>).queryOne === 'function') {
        const privacy = await getPrivacyState(db, route.registryIdentity.hostId).catch(() => null);
        if (privacy && privacy.phase !== 'idle') privacyBlocked = true;
      }
      if (privacyBlocked) {
        const wasActive = this.hasActiveSessions();
        this.clearReattachableEntry(route.sessionId, pending);
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
        this.notifyIdleIfNeeded(wasActive);
        continue;
      }
      this.clearReattachableEntry(route.sessionId, pending);
      route.daemonGeneration = daemonGeneration;
      route.daemonSuspended = false;
      route.actor = { ...route.actor, endpointGeneration: daemonGeneration } as RemoteDesktopActor;
      await this.renewLease(route);
      if (this.routesBySession.get(route.sessionId) === route && !route.daemonSuspended) {
        recovered++;
      }
    }
    if (remaining.length === 0) return recovered;

    if (!db || !this.hooks.supportsDefaultShieldedRoute?.()) {
      for (const route of remaining) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      }
      return recovered;
    }

    const byHost = new Map<string, RemoteDesktopRoute[]>();
    for (const route of remaining) {
      const group = byHost.get(route.registryIdentity.hostId) ?? [];
      group.push(route);
      byHost.set(route.registryIdentity.hostId, group);
    }

    for (const [hostId, routes] of byHost) {
      try {
        if (routes.some((route) => (
          this.routesBySession.get(route.sessionId) !== route
          || route.expiresAt <= this.now()
          || route.leaseExpiresAt <= this.now()
        ))) throw new Error('route_replacement_authority_expired');
        const priorState = await getPrivacyState(db, hostId);
        if (!priorState?.epochId
          || (priorState.phase !== 'starting' && priorState.phase !== 'active')
          || priorState.executionServerId !== this.hooks.serverId()) {
          throw new Error('route_replacement_not_shielded');
        }
        const replacements = await Promise.all(routes.map(async (route) => ({
          previous: {
            routeId: route.sessionId,
            routeGeneration: route.registryIdentity.routeGeneration,
          },
          replacement: {
            routeId: route.sessionId,
            routeGeneration: await this.allocateRouteGeneration(db),
          },
        })));
        const state = await joinShieldedRoute(db, {
          hostId,
          epochId: priorState.epochId,
          executionServerId: this.hooks.serverId(),
          daemonGeneration,
          replacements,
          now: this.now(),
        });

        for (let index = 0; index < routes.length; index++) {
          const route = routes[index]!;
          const replacement = replacements[index]!.replacement;
          route.daemonGeneration = daemonGeneration;
          route.registryIdentity.routeGeneration = replacement.routeGeneration;
          route.actor = { ...route.actor, endpointGeneration: daemonGeneration } as RemoteDesktopActor;
          route.reconnectAttempt += 1;
          route.state = REMOTE_DESKTOP_STATE.PREPARING;
          route.workerInputEnabled = false;
          route.auditedInputEnabled = false;
          route.statusReceived = false;
        }
        // Only dispatch after every process-local identity mirrors the atomic
        // database replacement.  A send failure can then close the exact new
        // rows rather than leaking an unreferenced shielding incarnation.
        for (const route of routes) {
          const iceAuthority = await this.resolveIceServers(route.userId ?? route.actor.auditId, {
            sessionId: route.sessionId,
            routeMode: route.mode,
          });
          if (this.routesBySession.get(route.sessionId) !== route || route.daemonGeneration !== daemonGeneration) {
            throw new Error('route_replacement_stale');
          }
          const capability = this.routeCapability(route);
          const authority = {
            requestId: route.requestId,
            sessionId: route.sessionId,
            capability,
            expiresAt: route.expiresAt,
            leaseExpiresAt: route.leaseExpiresAt,
            daemonGeneration,
            mode: route.mode,
            inputEpoch: route.inputEpoch,
            iceServers: iceAuthority.iceServers,
          };
          if (!this.hooks.sendDaemon({
            type: REMOTE_DESKTOP_MSG.PREPARE,
            ...authority,
            routeGeneration: route.registryIdentity.routeGeneration,
            reconnectAttempt: route.reconnectAttempt,
            ...this.relayCapForPrepare(iceAuthority),
          }, daemonGeneration)) {
            throw new Error('replacement_prepare_failed');
          }
        }

        const waitDeadline = Date.now() + REMOTE_DESKTOP_PRIVACY_LIMITS.ROUTE_REPLACEMENT_ACK_MS;
        let acknowledged = false;
        while (Date.now() < waitDeadline) {
          if (routes.some((route) => this.routesBySession.get(route.sessionId) !== route)) break;
          const current = await getPrivacyState(db, hostId);
          if (current?.epochId !== state.epochId || current.revision !== state.revision) break;
          if (current.phase === 'active'
            && current.routeSnapshot.length === current.acknowledgedRoutes.length
            && current.routeSnapshot.every((expected) => current.acknowledgedRoutes.some((actual) => (
              actual.routeId === expected.routeId
              && actual.routeGeneration === expected.routeGeneration
            )))) {
            await activateShieldedRouteReplacements(db, {
              hostId,
              epochId: state.epochId!,
              revision: state.revision,
              routes: state.routeSnapshot,
              now: this.now(),
            });
            acknowledged = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!acknowledged) throw new Error('replacement_shield_ack_timeout');

        for (const route of routes) {
          const replacementIce = await this.resolveIceServers(route.userId ?? route.actor.auditId, {
            sessionId: route.sessionId,
            routeMode: route.mode,
          });
          if (this.routesBySession.get(route.sessionId) !== route
            || route.expiresAt <= this.now()
            || route.leaseExpiresAt <= this.now()) {
            throw new Error('route_replacement_authority_expired');
          }
          route.daemonSuspended = false;
          const capability = this.routeCapability(route);
          this.hooks.sendBrowser(route.socket, {
            type: REMOTE_DESKTOP_MSG.AUTHORIZED,
            serverTime: this.now(),
            ...this.relayCapForBrowser(replacementIce),
            requestId: route.requestId,
            sessionId: route.sessionId,
            capability,
            expiresAt: route.expiresAt,
            leaseExpiresAt: route.leaseExpiresAt,
            daemonGeneration,
            mode: route.mode,
            inputEpoch: route.inputEpoch,
            iceServers: replacementIce.iceServers,
          });
          recovered++;
        }
      } catch {
        for (const route of routes) {
          this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
        }
      }
    }
    return recovered;
  }

  private async resumeRoute(
    socket: WebSocket,
    principalId: string,
    message: RemoteDesktopResume,
  ): Promise<boolean> {
    let route = this.routesBySession.get(message.sessionId);
    if (!route) {
      if (!this.hooks.daemonAvailable() || !this.hooks.daemonSupportsRemoteDesktop()) {
        this.counters.dropped++;
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE, true);
        return false;
      }
      const reattached = await this.tryReattachRoute(socket, principalId, message);
      if (!reattached) return false;
      route = reattached;
      principalId = reattached.principalId;
    }
    const exact = route.requestId === message.requestId
      && route.principalId === principalId
      && capabilityMatches(route, message.capability)
      && route.expiresAt > this.now()
      && route.leaseExpiresAt > this.now()
      && !route.daemonSuspended
      && route.daemonGeneration === this.hooks.daemonGeneration()
      && this.hooks.daemonAvailable()
      && this.hooks.daemonSupportsRemoteDesktop();
    if (!exact || (!route.browserDetached && route.socket !== socket)) {
      this.counters.dropped++;
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
      return false;
    }

    // Re-check durable account/share authority before moving the process-local
    // socket. A capability proves continuity, never continued permission.
    const socketEpoch = this.socketDisconnectEpoch.get(socket) ?? 0;
    const resumeSeq = ++this.resumeAttemptSeq;
    this.latestResumeSeqBySession.set(route.sessionId, resumeSeq);

    const canCommitResume = (): boolean => (
      this.routesBySession.get(route.sessionId) === route
      && !this.isSocketStale(socket, socketEpoch)
      && this.latestResumeSeqBySession.get(route.sessionId) === resumeSeq
      && (route.browserDetached || route.socket === socket)
      && route.expiresAt > this.now()
      && route.leaseExpiresAt > this.now()
      && !route.daemonSuspended
    );

    await this.renewLease(route);
    if (!canCommitResume()) return false;

    let iceAuthority: TurnIceServerAuthority;
    try {
      iceAuthority = await this.resolveIceServers(route.userId ?? route.actor.auditId, {
        sessionId: route.sessionId,
        routeMode: route.mode,
      });
    } catch {
      if (!this.isSocketStale(socket, socketEpoch)
        && this.latestResumeSeqBySession.get(route.sessionId) === resumeSeq) {
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
      }
      return false;
    }
    if (!canCommitResume()
      || route.daemonGeneration !== this.hooks.daemonGeneration()
      || !this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsRemoteDesktop()) {
      return false;
    }
    this.latestResumeSeqBySession.delete(route.sessionId);

    if (route.browserReconnectTimer) clearTimeout(route.browserReconnectTimer);
    route.browserReconnectTimer = null;
    route.socket = socket;
    route.browserDetached = false;
    this.hooks.sendBrowser(socket, {
      type: REMOTE_DESKTOP_MSG.RESUMED,
      serverTime: this.now(),
      requestId: route.requestId,
      sessionId: route.sessionId,
      capability: this.routeCapability(route),
      expiresAt: route.expiresAt,
      leaseExpiresAt: route.leaseExpiresAt,
      daemonGeneration: route.daemonGeneration,
      mode: route.mode,
      inputEpoch: route.inputEpoch,
      iceServers: iceAuthority.iceServers,
    });
    this.audit(REMOTE_DESKTOP_AUDIT_EVENT.RECONNECTING, route, {
      signalingResumed: true,
      reconnectAttempt: route.reconnectAttempt,
    });
    this.publishCollaborationCounts(route.sessionId);
    return true;
  }

  private async tryReattachRoute(
    socket: WebSocket,
    principalId: string,
    message: RemoteDesktopResume,
  ): Promise<RemoteDesktopRoute | null> {
    const now = this.now();
    const pending = this.reattachableRoutes.get(message.sessionId);
    const offeredHash = hashCapability(message.capability);
    const generation = this.hooks.daemonGeneration();
    const matchesPending = Boolean(
      pending
      && !pending.terminating
      && pending.daemonGeneration === generation
      && pending.summary.requestId === message.requestId
      && offeredHash.length === pending.capabilityHash.length
      && timingSafeEqual(offeredHash, pending.capabilityHash)
      && pending.expiresAt > now
      && pending.leaseExpiresAt > now,
    );
    if (!matchesPending || !pending) {
      this.counters.dropped++;
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
      return null;
    }

    const db = this.hooks.database();
    if (!db) {
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
      return null;
    }

    const isPendingOwner = () => (
      this.reattachableRoutes.get(message.sessionId) === pending
      && !pending.terminating
      && !this.routesBySession.has(message.sessionId)
      && this.hooks.daemonGeneration() === generation
    );

    const abortPendingReattach = (stopOnDaemon: boolean): void => {
      if (!isPendingOwner()) return;
      if (stopOnDaemon) {
        // Keep the entry active (marked terminating, unable to reattach) until the
        // daemon confirms termination with TERMINAL, its lease expires, or its generation ends.
        pending.terminating = true;
        this.hooks.sendDaemon({
          type: REMOTE_DESKTOP_MSG.STOP,
          requestId: pending.summary.requestId,
          sessionId: pending.summary.sessionId,
          capability: pending.summary.capability,
        }, generation);
        return;
      }
      const wasActive = this.hasActiveSessions();
      this.clearReattachableEntry(message.sessionId, pending);
      this.notifyIdleIfNeeded(wasActive);
    };

    const hasRealDb = typeof (db as Partial<Database>).queryOne === 'function';
    if (principalId.startsWith('account:')) {
      const userId = principalId.slice('account:'.length);
      let snapshot: Awaited<ReturnType<RemoteDesktopRouter['resolveStableAccountAccess']>>;
      try {
        snapshot = await this.resolveStableAccountAccess(db, userId, now);
      } catch {
        // Transient DB failure: preserve reattachableRoutes protection until lease/TERMINAL.
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
        return null;
      }
      if (!isPendingOwner()) {
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
        return null;
      }
      const accessError = await this.admissionError(snapshot.access, this.now());
      if (accessError) {
        abortPendingReattach(true);
        this.sendError(socket, message.requestId, accessError.error, accessError.retryable);
        return null;
      }
      let hostId: string | null = null;
      let routeGeneration = pending.summary.routeGeneration ?? 1;
      if (hasRealDb) {
        try {
          hostId = await resolveHostIdForServer(db, this.hooks.serverId());
        } catch {
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
          return null;
        }
        if (!isPendingOwner()) {
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
          return null;
        }
        if (!hostId) {
          abortPendingReattach(true);
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
          return null;
        }
        let privacy: Awaited<ReturnType<typeof getPrivacyState>>;
        try {
          privacy = await getPrivacyState(db, hostId);
        } catch {
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
          return null;
        }
        if (!isPendingOwner()) {
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
          return null;
        }
        if (privacy && privacy.phase !== 'idle') {
          abortPendingReattach(true);
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
          return null;
        }
        let durableRoute: { route_generation: number; state: string } | null = null;
        try {
          durableRoute = await db.queryOne<{ route_generation: number; state: string }>(
            `SELECT route_generation, state
               FROM remote_desktop_host_routes
              WHERE host_id = $1 AND route_id = $2
              ORDER BY route_generation DESC
              LIMIT 1`,
            [hostId, pending.summary.sessionId],
          );
        } catch {
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
          return null;
        }
        if (!isPendingOwner()) {
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
          return null;
        }
        if (!durableRoute
          || durableRoute.state !== 'active'
          || (pending.summary.routeGeneration !== undefined
            && durableRoute.route_generation !== pending.summary.routeGeneration)) {
          abortPendingReattach(true);
          this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
          return null;
        }
        routeGeneration = durableRoute.route_generation;
      }
      const resolvedHostId = hostId ?? `reattach-${this.hooks.serverId()}`;
      const ceiling = this.accessModeCeiling(snapshot.access!);
      let mode = pending.summary.mode;
      let inputEpoch = pending.summary.inputEpoch;
      if (ceiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW && mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
        mode = REMOTE_DESKTOP_ACCESS_MODE.VIEW;
        inputEpoch += 1;
      }
      const route = this.createRoute({
        requestId: pending.summary.requestId,
        sessionId: pending.summary.sessionId,
        socket,
        userId,
        accessRole: snapshot.access!.access_role,
        principalId,
        actor: {
          source: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT,
          auditId: userId,
          userId,
          hostId: resolvedHostId,
          endpointGeneration: generation,
          modeCeiling: ceiling,
          authorityGeneration: 0,
          expiryRevision: 0,
          expiresAt: 0,
        },
        daemonGeneration: generation,
        capability: message.capability,
        rawCapability: message.capability,
        createdAt: this.now(),
        expiresAt: pending.expiresAt,
        leaseExpiresAt: pending.leaseExpiresAt,
        mode,
        inputEpoch,
        reconnectAttempt: 1,
        registryIdentity: {
          hostId: resolvedHostId,
          routeGeneration,
          authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
        },
        peerConnected: pending.summary.peerConnected,
        initialState: pending.summary.state,
      });
      route.browserDetached = true;
      this.routesBySession.set(route.sessionId, route);
      this.sessionByRequest.set(route.requestId, route.sessionId);
      this.clearReattachableEntry(message.sessionId, pending);
      if (ceiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW && pending.summary.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
        this.hooks.sendDaemon(this.modeState(route), generation);
      }
      return route;
    }

    if (principalId !== '') {
      abortPendingReattach(true);
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
      return null;
    }

    let resolvedGuest: Awaited<ReturnType<NonNullable<RemoteDesktopRouterHooks['resolveActiveGuestRouteForResume']>>> | null = null;
    try {
      resolvedGuest = await this.hooks.resolveActiveGuestRouteForResume?.({
        sessionId: message.sessionId,
        now,
      }) ?? null;
    } catch {
      // Transient DB failure: preserve reattachableRoutes protection until lease/TERMINAL.
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
      return null;
    }
    if (!isPendingOwner()) {
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
      return null;
    }
    if (!resolvedGuest
      || (pending.summary.routeGeneration !== undefined
        && resolvedGuest.registryIdentity.routeGeneration !== pending.summary.routeGeneration)) {
      abortPendingReattach(true);
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
      return null;
    }
    if (hasRealDb) {
      let privacy: Awaited<ReturnType<typeof getPrivacyState>>;
      try {
        privacy = await getPrivacyState(db, resolvedGuest.registryIdentity.hostId);
      } catch {
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
        return null;
      }
      if (!isPendingOwner()) {
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
        return null;
      }
      if (privacy && privacy.phase !== 'idle') {
        abortPendingReattach(true);
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
        return null;
      }
    }
    const actorExpiry = resolvedGuest.actor.expiresAt === 0
      ? Number.MAX_SAFE_INTEGER
      : resolvedGuest.actor.expiresAt;
    const expiresAt = Math.min(pending.expiresAt, actorExpiry);
    const leaseExpiresAt = Math.min(pending.leaseExpiresAt, expiresAt);
    if (expiresAt <= this.now() || leaseExpiresAt <= this.now()) {
      abortPendingReattach(true);
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
      return null;
    }
    let mode = pending.summary.mode;
    let inputEpoch = pending.summary.inputEpoch;
    if (resolvedGuest.actor.modeCeiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW
      && mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
      mode = REMOTE_DESKTOP_ACCESS_MODE.VIEW;
      inputEpoch += 1;
    }
    const route = this.createRoute({
      requestId: pending.summary.requestId,
      sessionId: pending.summary.sessionId,
      socket,
      principalId: resolvedGuest.principalId,
      actor: { ...resolvedGuest.actor, endpointGeneration: generation },
      daemonGeneration: generation,
      capability: message.capability,
      rawCapability: message.capability,
      createdAt: this.now(),
      expiresAt,
      leaseExpiresAt,
      mode,
      inputEpoch,
      reconnectAttempt: 1,
      registryIdentity: resolvedGuest.registryIdentity,
      peerConnected: pending.summary.peerConnected,
      initialState: pending.summary.state,
    });
    route.browserDetached = true;
    this.routesBySession.set(route.sessionId, route);
    this.sessionByRequest.set(route.requestId, route.sessionId);
    this.clearReattachableEntry(message.sessionId, pending);
    if (resolvedGuest.actor.modeCeiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW
      && pending.summary.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
      this.hooks.sendDaemon(this.modeState(route), generation);
    }
    return route;
  }

  private detachRoute(route: RemoteDesktopRoute, socket: WebSocket): void {
    if (this.routesBySession.get(route.sessionId) !== route
      || route.socket !== socket
      || route.browserDetached) return;
    route.browserDetached = true;
    // Fence every input frame already queued by the disconnected browser.
    // The resumed browser learns the new epoch only after durable authority is
    // revalidated, and must re-acknowledge the current frame before Control.
    route.inputEpoch += 1;
    route.workerInputEnabled = false;
    route.auditedInputEnabled = false;
    if (!this.hooks.sendDaemon(this.modeState(route), route.daemonGeneration)) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      return;
    }
    this.audit(REMOTE_DESKTOP_AUDIT_EVENT.RECONNECTING, route, {
      browserDisconnected: true,
      inputEpoch: route.inputEpoch,
    });
    this.publishCollaborationCounts(route.sessionId);
    route.browserReconnectTimer = this.timer(() => {
      route.browserReconnectTimer = null;
      if (this.routesBySession.get(route.sessionId) === route && route.browserDetached) {
        const awaitTerminal = this.shouldAwaitDaemonTerminalForRoute(route, true);
        this.stopDaemon(route);
        this.audit(REMOTE_DESKTOP_AUDIT_EVENT.STOPPED, route, {
          browserDisconnected: true,
          reconnectGraceExpired: true,
        });
        this.deleteRoute(route, awaitTerminal, 'reconnect_grace_expired');
      }
    }, REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS);
  }

  dropSocket(socket: WebSocket): void {
    this.socketDisconnectEpoch.set(socket, (this.socketDisconnectEpoch.get(socket) ?? 0) + 1);
    const wasActive = this.hasActiveSessions();
    this.startsBySocket.delete(socket);
    this.guestPrincipalBySocket.delete(socket);
    const pending = this.pendingGuestBySocket.get(socket);
    if (pending) {
      this.clearPendingGuestTimer(pending);
      this.pendingGuestBySocket.delete(socket);
      this.closePendingGuest(pending, 'browser_disconnect');
    }
    for (const route of [...this.routesBySession.values()]) {
      if (route.socket === socket) {
        this.detachRoute(route, socket);
      }
    }
    this.notifyIdleIfNeeded(wasActive);
  }

  stopAll(reason: RemoteDesktopTerminalReason = REMOTE_DESKTOP_TERMINAL_REASON.INTERNAL_ERROR): void {
    const wasActive = this.hasActiveSessions();
    this.authorizationEpoch++;
    const currentGeneration = this.hooks.daemonGeneration();
    const daemonAlive = reason !== REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED
      && this.hooks.daemonAvailable();
    const now = this.now();
    for (const [sessionId, entry] of [...this.reattachableRoutes.entries()]) {
      if (
        daemonAlive
        && entry.daemonGeneration === currentGeneration
        && entry.expiresAt > now
        && entry.leaseExpiresAt > now
      ) {
        entry.terminating = true;
        this.hooks.sendDaemon({
          type: REMOTE_DESKTOP_MSG.STOP,
          requestId: entry.summary.requestId,
          sessionId: entry.summary.sessionId,
          capability: entry.summary.capability,
        }, entry.daemonGeneration);
        continue;
      }
      this.clearReattachableEntry(sessionId, entry);
    }
    for (const [socket, pending] of [...this.pendingGuestBySocket.entries()]) {
      this.clearPendingGuestTimer(pending);
      this.pendingGuestBySocket.delete(socket);
      this.closePendingGuest(pending, 'authority_revoked');
      this.sendError(socket, mintOpaque(16), REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, false);
      try { socket.close(1008, reason); } catch { /* already closed/test double */ }
    }
    const routes = [...this.routesBySession.values()];
    for (const route of routes) {
      this.failRoute(
        route,
        reason,
        reason !== REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED && this.hooks.daemonAvailable(),
      );
    }
    if (routes.length === 0) {
      this.notifyIdleIfNeeded(wasActive);
    }
  }

  /** Re-resolve live grants after share/group mutations; omitted actor rechecks this target's active routes. */
  async revalidateUser(userId?: string): Promise<void> {
    // Fence pending START and already-running lease SQL, not just routes currently in the registry.
    this.authorizationEpoch++;
    const routes = [...this.routesBySession.values()].filter((route) => userId === undefined || route.userId === userId);
    await Promise.all(routes.map((route) => this.renewLease(route)));
  }

  /** Metadata-only status; capabilities, signaling, ICE and input never leave the registry. */
  sessionsForUser(userId: string): RemoteDesktopSessionSummary[] {
    return [...this.routesBySession.values()]
      .filter((route) => route.userId === userId)
      .map((route) => ({
        sessionId: route.sessionId,
        mode: route.mode,
        inputEpoch: route.inputEpoch,
        state: route.state,
        createdAt: route.createdAt,
        expiresAt: route.expiresAt,
        leaseExpiresAt: route.leaseExpiresAt,
        ...(route.selectedDisplayId === undefined
          ? {}
          : { selectedDisplayId: route.selectedDisplayId }),
        ...(route.layoutRevision === undefined
          ? {}
          : { layoutRevision: route.layoutRevision }),
      }));
  }

  stopSessionForUser(userId: string, sessionId: string): boolean {
    const route = this.routesBySession.get(sessionId);
    if (!route || route.userId !== userId) return false;
    this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER, true);
    return true;
  }

  /**
   * Push refreshed ICE server configuration (and optional ICE restart signal) to
   * matching active browser sessions without touching daemon-side commands.
   */
  updateRouteIceServers(
    selector: { sessionId?: string; userId?: string },
    authority: TurnIceServerAuthority,
    opts: { restartIce?: boolean } = {},
  ): number {
    const now = this.now();
    let updated = 0;
    for (const route of [...this.routesBySession.values()]) {
      if (selector.sessionId !== undefined && route.sessionId !== selector.sessionId) continue;
      const routeUserId = route.userId ?? route.actor.auditId;
      if (selector.userId !== undefined && routeUserId !== selector.userId) continue;
      if (authority.credentialExpiresAt !== undefined) {
        const hardIceExpiry = authority.credentialExpiresAt - TURN_SERVICE_DEFAULTS.CREDENTIAL_EXPIRY_SAFETY_MS;
        if (hardIceExpiry <= now) {
          this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
          continue;
        }
        if (hardIceExpiry < route.expiresAt) {
          route.expiresAt = hardIceExpiry;
          clearTimeout(route.absoluteTimer);
          route.absoluteTimer = this.timer(() => {
            if (this.routesBySession.get(route.sessionId) === route) {
              this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
            }
          }, Math.max(0, route.expiresAt - this.now()));
          const nextLease = Math.min(route.leaseExpiresAt, route.expiresAt);
          if (nextLease < route.leaseExpiresAt) {
            route.leaseExpiresAt = nextLease;
            clearTimeout(route.leaseTimer);
            route.leaseTimer = this.scheduleLeaseExpiry(route);
          }
        }
      }
      if (route.browserDetached) continue;
      this.hooks.sendBrowser(route.socket, {
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        requestId: route.requestId,
        sessionId: route.sessionId,
        capability: this.routeCapability(route),
        iceServers: authority.iceServers,
        ...(opts.restartIce !== undefined ? { restartIce: opts.restartIce } : {}),
        ...this.relayCapForBrowser(authority),
        ...(authority.credentialExpiresAt !== undefined ? { expiresAt: route.expiresAt } : {}),
        serverTime: now,
      });
      updated++;
    }
    return updated;
  }

  /**
   * Apply one already-authorized durable guest effect to the exact live
   * process-local route. The production adapter verifies the PostgreSQL
   * authority tuple before entering this method; this layer additionally
   * binds the side effect to the in-memory host + route generation so an
   * event can never land on a replacement route.
   */
  applyGuestOutboxEffect(
    event: RemoteDesktopOutboxEvent,
    routeId: string,
    routeGeneration: number,
    authority: RemoteDesktopGuestOutboxAuthorityMatch,
  ): RemoteDesktopOutboxApplyResult {
    const pendingEntry = [...this.pendingGuestBySocket.entries()].find(([, pending]) => (
      pending.sessionId === routeId
    ));
    if (pendingEntry) {
      const [socket, pending] = pendingEntry;
      if (!remoteDesktopOutboxAuthorityMatches(event, authority)
        || pending.registryIdentity.hostId !== event.hostId
        || !remoteDesktopRouteAuthorityTransitionMatches(pending.registryIdentity, event)
        || pending.registryIdentity.routeGeneration !== routeGeneration) {
        return { status: 'not_owner' };
      }
      // A pending route has not reached PREPARE and therefore cannot apply a
      // downgrade or deadline in place safely: its local-consent prompt may
      // already describe the old mode/deadline. Cancel the exact admission and
      // require a fresh bootstrap against current authority instead.
      const wasActive = this.hasActiveSessions();
      this.clearPendingGuestTimer(pending);
      this.pendingGuestBySocket.delete(socket);
      this.closePendingGuest(pending, 'authority_revoked');
      try { socket.close(1008, 'unavailable'); } catch { /* already closed/test double */ }
      this.notifyIdleIfNeeded(wasActive);
      return { status: 'applied' };
    }

    const route = this.routesBySession.get(routeId);
    if (!remoteDesktopOutboxAuthorityMatches(event, authority)
      || !route
      || route.registryIdentity.hostId !== event.hostId
      || !remoteDesktopRouteAuthorityTransitionMatches(route.registryIdentity, event)
      || route.registryIdentity.routeGeneration !== routeGeneration
      || route.daemonGeneration !== this.hooks.daemonGeneration()) {
      return { status: 'not_owner' };
    }

    if (event.effect === REMOTE_DESKTOP_OUTBOX_EFFECT.TERMINAL) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED, true);
      return { status: 'applied' };
    }

    if (event.effect === REMOTE_DESKTOP_OUTBOX_EFFECT.DOWNGRADE) {
      if (route.mode === REMOTE_DESKTOP_ACCESS_MODE.VIEW) return { status: 'duplicate' };
      route.mode = REMOTE_DESKTOP_ACCESS_MODE.VIEW;
      route.inputEpoch += 1;
      const state = {
        ...this.modeState(route),
        reason: REMOTE_DESKTOP_MODE_REASON.AUTHORITY_LOST,
      };
      if (!this.hooks.sendDaemon(state, route.daemonGeneration)) {
        // Termination is stricter than a downgrade and prevents stale Control
        // from surviving a lost daemon generation.
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      } else {
        this.publishCollaborationCounts();
      }
      return { status: 'applied' };
    }

    if (event.deadlineAt === undefined) return { status: 'not_owner' };
    const deadlineAt = Math.min(route.expiresAt, event.deadlineAt);
    if (deadlineAt === route.expiresAt) return { status: 'duplicate' };
    route.expiresAt = deadlineAt;
    clearTimeout(route.absoluteTimer);
    route.absoluteTimer = this.timer(() => {
      if (this.routesBySession.get(route.sessionId) === route) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
      }
    }, Math.max(0, deadlineAt - this.now()));

    if (deadlineAt <= this.now()) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
      return { status: 'applied' };
    }

    const nextLease = Math.min(route.leaseExpiresAt, deadlineAt);
    if (nextLease < route.leaseExpiresAt) {
      route.leaseExpiresAt = nextLease;
      clearTimeout(route.leaseTimer);
      route.leaseTimer = this.scheduleLeaseExpiry(route);
      if (!this.hooks.sendDaemon({
        type: REMOTE_DESKTOP_MSG.LEASE,
        requestId: route.requestId,
        sessionId: route.sessionId,
        capability: this.routeCapability(route),
        leaseExpiresAt: nextLease,
        daemonGeneration: route.daemonGeneration,
        routeGeneration: route.registryIdentity.routeGeneration,
        mode: route.mode,
        inputEpoch: route.inputEpoch,
      }, route.daemonGeneration)) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      }
    }
    return { status: 'applied' };
  }

  private async authorize(socket: WebSocket, userId: string, start: RemoteDesktopStart): Promise<void> {
    const socketEpoch = this.socketDisconnectEpoch.get(socket) ?? 0;
    if (!this.consumeStartBudget(socket, userId)) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.SESSION_LIMIT, true);
      return;
    }
    this.auditRequest(userId);
    if (this.sessionByRequest.has(start.requestId)) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INVALID_REQUEST, false);
      return;
    }
    let counts = this.countActiveRoutes(socket, userId);
    if (this.machineRouteLimitReached(counts.total)
      || counts.userCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_USER) {
      await this.evictDetachedRoutesForLimits(socket, userId);
      if (this.isSocketStale(socket, socketEpoch)) return;
      counts = this.countActiveRoutes(socket, userId);
    }
    if (this.machineRouteLimitReached(counts.total)
      || counts.socketCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_BROWSER
      || counts.userCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_USER) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.SESSION_LIMIT, true);
      return;
    }
    if (this.hooks.featureEnabled?.() === false) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, false);
      return;
    }
    if (!this.hooks.daemonAvailable()) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE, true);
      return;
    }
    if (!this.hooks.daemonSupportsRemoteDesktop()) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, true);
      return;
    }
    const db = this.hooks.database();
    if (!db) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
      return;
    }

    const rejectAdmissionError = (error: unknown) => {
      this.reject(
        socket,
        start.requestId,
        error instanceof PrivacyBarrierError && error.refusal === PRIVACY_REFUSAL.ROUTE_LIMIT
          ? REMOTE_DESKTOP_ERROR.SESSION_LIMIT
          : error instanceof PrivacyBarrierError
            ? REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE
            : REMOTE_DESKTOP_ERROR.INTERNAL_ERROR,
        true,
      );
    };

    const buildAccountRoute = (input: {
      currentAccess: ControlledMachineAccessRow;
      registryIdentity: RemoteDesktopRouteRegistryIdentity;
      routeSessionId: string;
      routeCapability: string;
      routeGenerationNum: number;
      createdAt: number;
      routeExpiresAt: number;
      routeLeaseExpiresAt: number;
    }): RemoteDesktopRoute => {
      const accessModeCeiling = this.accessModeCeiling(input.currentAccess);
      const initialMode = accessModeCeiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW
        ? REMOTE_DESKTOP_ACCESS_MODE.VIEW
        : this.admittedMode();
      return this.createRoute({
        requestId: start.requestId,
        sessionId: input.routeSessionId,
        socket,
        userId,
        accessRole: input.currentAccess.access_role,
        principalId: `account:${userId}`,
        actor: {
          source: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT,
          auditId: userId,
          userId,
          hostId: input.registryIdentity.hostId,
          endpointGeneration: input.routeGenerationNum,
          modeCeiling: accessModeCeiling,
          authorityGeneration: 0,
          expiryRevision: 0,
          expiresAt: 0,
        },
        daemonGeneration: input.routeGenerationNum,
        capability: input.routeCapability,
        createdAt: input.createdAt,
        expiresAt: input.routeExpiresAt,
        leaseExpiresAt: input.routeLeaseExpiresAt,
        // An admitted Owner/Participant session defaults to its own Control
        // authority. The worker still gates injection until all three WebRTC
        // DataChannels are open, and another peer's mode remains independent.
        // A v3 node lists its adapters; one without input -- a Mac whose
        // Accessibility is not granted -- refuses a Control PREPARE outright, so
        // admitting it as Control failed every attempt with worker_failed and
        // the browser retried forever. It is admitted to View instead.
        mode: initialMode,
        // A read-only route has no input authority yet.  Windows PREPARE
        // validates this initial fence as view+0; control routes start at the
        // first control epoch.  Sending view+1 makes the worker reject an
        // otherwise authorized shared viewer as protocol_error.
        inputEpoch: initialMode === REMOTE_DESKTOP_ACCESS_MODE.VIEW ? 0 : 1,
        reconnectAttempt: start.reconnectAttempt ?? 0,
        registryIdentity: input.registryIdentity,
      });
    };

    if (this.routeRegistry.admitAccountRoute) {
      let admitted: {
        sessionId: string;
        capability: string;
        generation: number;
        expiresAt: number;
        leaseExpiresAt: number;
        iceAuthority: TurnIceServerAuthority;
        registryIdentity: RemoteDesktopRouteRegistryIdentity;
        route: RemoteDesktopRoute;
      } | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const generation = this.hooks.daemonGeneration();
        const queryStartedAt = this.now();
        let snapshot: Awaited<ReturnType<RemoteDesktopRouter['resolveStableAccountAccess']>>;
        try {
          snapshot = await this.resolveStableAccountAccess(db, userId, queryStartedAt);
        } catch {
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
          return;
        }
        if (this.isSocketStale(socket, socketEpoch)) return;
        const authorizedAt = this.now();
        const accessError = await this.admissionError(snapshot.access, authorizedAt);
        if (this.isSocketStale(socket, socketEpoch)) return;
        if (accessError) {
          this.reject(socket, start.requestId, accessError.error, accessError.retryable);
          return;
        }
        // Re-check epoch immediately after async presence resolution before hitting PG.
        if (snapshot.epoch !== this.authorizationEpoch) {
          continue;
        }
        if (generation !== this.hooks.daemonGeneration()
          || !this.hooks.daemonAvailable()
          || !this.hooks.daemonSupportsRemoteDesktop()) {
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE, true);
          return;
        }
        if (this.machineRouteLimitReached(this.routesBySession.size)) {
          await this.evictDetachedRoutesForLimits(socket, userId);
          if (this.isSocketStale(socket, socketEpoch)) return;
          if (snapshot.epoch !== this.authorizationEpoch) {
            continue;
          }
        }
        const postAccessCounts = this.countActiveRoutes(socket, userId);
        if (this.machineRouteLimitReached(postAccessCounts.total)
          || postAccessCounts.socketCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_BROWSER
          || postAccessCounts.userCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_USER) {
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.SESSION_LIMIT, true);
          return;
        }
        const attemptSessionId = mintOpaque();
        const attemptAccessCeiling = this.accessModeCeiling(snapshot.access!);
        const attemptRouteMode = attemptAccessCeiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW
          ? REMOTE_DESKTOP_ACCESS_MODE.VIEW
          : this.admittedMode();
        let iceAuthority: TurnIceServerAuthority;
        try {
          iceAuthority = await this.resolveIceServers(userId, {
            sessionId: attemptSessionId,
            routeMode: attemptRouteMode,
          });
        } catch {
          if (!this.isSocketStale(socket, socketEpoch)) {
            this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
          }
          return;
        }
        if (this.isSocketStale(socket, socketEpoch)) return;
        if (snapshot.epoch !== this.authorizationEpoch) {
          continue;
        }
        if (generation !== this.hooks.daemonGeneration()
          || !this.hooks.daemonAvailable()
          || !this.hooks.daemonSupportsRemoteDesktop()) {
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE, true);
          return;
        }
        const hardIceExpiry = iceAuthority.credentialExpiresAt === undefined
          ? Number.MAX_SAFE_INTEGER
          : iceAuthority.credentialExpiresAt - TURN_SERVICE_DEFAULTS.CREDENTIAL_EXPIRY_SAFETY_MS;
        const hardAccessExpiry = snapshot.access!.access_role !== 'owner'
          && typeof snapshot.access!.access_expires_at === 'number'
          && Number.isSafeInteger(snapshot.access!.access_expires_at)
          ? snapshot.access!.access_expires_at
          : Number.MAX_SAFE_INTEGER;
        const expiresAt = Math.min(
          authorizedAt + REMOTE_DESKTOP_LIMITS.ABSOLUTE_LIFETIME_MS,
          hardIceExpiry,
          hardAccessExpiry,
        );
        if (expiresAt <= authorizedAt) {
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.AUTHORITY_EXPIRED, true);
          return;
        }
        const leaseExpiresAt = Math.min(
          authorizedAt + REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS,
          expiresAt,
        );
        let customRouteGeneration: number | undefined;
        if (this.hooks.allocateRouteGeneration) {
          const allocated = await this.allocateRouteGeneration(db).catch(() => null);
          if (this.isSocketStale(socket, socketEpoch)) return;
          if (allocated === null) {
            this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
            return;
          }
          if (snapshot.epoch !== this.authorizationEpoch) {
            continue;
          }
          customRouteGeneration = allocated;
        }
        const preAdmitNow = this.now();
        if (isAccountAccessExpired(snapshot.access, preAdmitNow)
          || (snapshot.access?.node_role === NODE_ROLE.CONTROLLED && !machineGroupInvalidationReady(db))) {
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.ACCESS_DENIED, false);
          return;
        }
        const attemptCapability = this.deriveCapability(start.requestId, attemptSessionId);
        let registryIdentity: RemoteDesktopRouteRegistryIdentity;
        try {
          registryIdentity = await this.routeRegistry.admitAccountRoute(db, {
            serverId: this.hooks.serverId(),
            routeId: attemptSessionId,
            ...(customRouteGeneration !== undefined ? { routeGeneration: customRouteGeneration } : {}),
            ...(snapshot.revision >= 0 ? { expectedGroupRevision: snapshot.revision } : {}),
            now: authorizedAt,
          });
        } catch (error) {
          if (this.isSocketStale(socket, socketEpoch)) return;
          if (error instanceof AccountAdmissionStaleError) {
            continue;
          }
          rejectAdmissionError(error);
          return;
        }

        // ZERO awaits after admitAccountRoute commits unless closing a stale/invalidated route:
        // synchronously fence against browser disconnect, concurrent revoke/downgrade, daemon disconnect, expiry,
        // duplicate requestId, or limit exhaustion before registering and sending PREPARE.
        if (this.isSocketStale(socket, socketEpoch)) {
          await this.routeRegistry.close(db, {
            ...registryIdentity,
            routeId: attemptSessionId,
            now: this.now(),
          }).catch(() => {});
          return;
        }
        if (snapshot.epoch !== this.authorizationEpoch) {
          await this.routeRegistry.close(db, {
            ...registryIdentity,
            routeId: attemptSessionId,
            now: this.now(),
          }).catch(() => {});
          continue;
        }
        const releaseNow = this.now();
        if ((snapshot.access?.node_role === NODE_ROLE.CONTROLLED && !machineGroupInvalidationReady(db))
          || isAccountAccessExpired(snapshot.access, releaseNow)) {
          await this.routeRegistry.close(db, {
            ...registryIdentity,
            routeId: attemptSessionId,
            now: releaseNow,
          }).catch(() => {});
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.ACCESS_DENIED, false);
          return;
        }
        if (generation !== this.hooks.daemonGeneration()
          || !this.hooks.daemonAvailable()
          || !this.hooks.daemonSupportsRemoteDesktop()) {
          await this.routeRegistry.close(db, {
            ...registryIdentity,
            routeId: attemptSessionId,
            now: releaseNow,
          }).catch(() => {});
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE, true);
          return;
        }
        if (expiresAt <= releaseNow || leaseExpiresAt <= releaseNow) {
          await this.routeRegistry.close(db, {
            ...registryIdentity,
            routeId: attemptSessionId,
            now: releaseNow,
          }).catch(() => {});
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.AUTHORITY_EXPIRED, true);
          return;
        }
        if (this.sessionByRequest.has(start.requestId)) {
          await this.routeRegistry.close(db, {
            ...registryIdentity,
            routeId: attemptSessionId,
            now: releaseNow,
          }).catch(() => {});
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INVALID_REQUEST, false);
          return;
        }
        const finalCounts = this.countActiveRoutes(socket, userId);
        if (this.machineRouteLimitReached(finalCounts.total)
          || finalCounts.socketCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_BROWSER
          || finalCounts.userCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_USER) {
          await this.routeRegistry.close(db, {
            ...registryIdentity,
            routeId: attemptSessionId,
            now: releaseNow,
          }).catch(() => {});
          this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.SESSION_LIMIT, true);
          return;
        }

        const route = buildAccountRoute({
          currentAccess: snapshot.access!,
          registryIdentity,
          routeSessionId: attemptSessionId,
          routeCapability: attemptCapability,
          routeGenerationNum: generation,
          createdAt: authorizedAt,
          routeExpiresAt: expiresAt,
          routeLeaseExpiresAt: leaseExpiresAt,
        });
        this.routesBySession.set(attemptSessionId, route);
        this.sessionByRequest.set(start.requestId, attemptSessionId);
        admitted = {
          sessionId: attemptSessionId,
          capability: attemptCapability,
          generation,
          expiresAt,
          leaseExpiresAt,
          iceAuthority,
          registryIdentity,
          route,
        };
        break;
      }
      if (!admitted) {
        this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.ACCESS_DENIED, true);
        return;
      }
      const authority = {
        requestId: start.requestId,
        sessionId: admitted.sessionId,
        capability: admitted.capability,
        expiresAt: admitted.expiresAt,
        leaseExpiresAt: admitted.leaseExpiresAt,
        daemonGeneration: admitted.generation,
        mode: admitted.route.mode,
        inputEpoch: admitted.route.inputEpoch,
        iceServers: admitted.iceAuthority.iceServers,
      };
      if (!this.hooks.sendDaemon({
        type: REMOTE_DESKTOP_MSG.PREPARE,
        ...authority,
        routeGeneration: admitted.registryIdentity.routeGeneration,
        ...(admitted.route.reconnectAttempt > 0 ? { reconnectAttempt: admitted.route.reconnectAttempt } : {}),
        ...this.relayCapForPrepare(admitted.iceAuthority),
      }, admitted.generation)) {
        this.failRoute(admitted.route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
        return;
      }
      this.hooks.sendBrowser(socket, {
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...authority,
        serverTime: this.now(),
        ...this.relayCapForBrowser(admitted.iceAuthority),
      });
      this.counters.admitted++;
      this.audit(REMOTE_DESKTOP_AUDIT_EVENT.ADMITTED, admitted.route, {
        reconnectAttempt: admitted.route.reconnectAttempt,
      });
      if (admitted.route.reconnectAttempt > 0) {
        this.audit(REMOTE_DESKTOP_AUDIT_EVENT.RECONNECTING, admitted.route, {
          reconnectAttempt: admitted.route.reconnectAttempt,
        });
      }
      this.publishCollaborationCounts();
      return;
    }

    const generation = this.hooks.daemonGeneration();
    const queryStartedAt = this.now();
    let access: ControlledMachineAccessRow | null;
    let snapshot: Awaited<ReturnType<RemoteDesktopRouter['resolveStableAccountAccess']>>;
    try {
      snapshot = await this.resolveStableAccountAccess(db, userId, queryStartedAt);
      access = snapshot.access;
    } catch {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
      return;
    }
    if (this.isSocketStale(socket, socketEpoch)) return;
    const authorizedAt = this.now();
    const accessError = await this.admissionError(access, authorizedAt);
    if (this.isSocketStale(socket, socketEpoch)) return;
    if (accessError) {
      this.reject(socket, start.requestId, accessError.error, accessError.retryable);
      return;
    }
    if (generation !== this.hooks.daemonGeneration()
      || !this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsRemoteDesktop()) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE, true);
      return;
    }
    // Serialize the DB await with the bounded machine registry so concurrent
    // starts cannot oversubscribe peer/encoder/TURN resources.
    if (this.machineRouteLimitReached(this.routesBySession.size)) {
      await this.evictDetachedRoutesForLimits(socket, userId);
      if (this.isSocketStale(socket, socketEpoch)) return;
    }
    const postAccessCounts = this.countActiveRoutes(socket, userId);
    if (this.machineRouteLimitReached(postAccessCounts.total)
      || postAccessCounts.socketCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_BROWSER
      || postAccessCounts.userCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_USER) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.SESSION_LIMIT, true);
      return;
    }

    const sessionId = mintOpaque();
    const fallbackRouteMode = this.accessModeCeiling(access!) === REMOTE_DESKTOP_ACCESS_MODE.VIEW
      ? REMOTE_DESKTOP_ACCESS_MODE.VIEW
      : this.admittedMode();
    let iceAuthority: TurnIceServerAuthority;
    try {
      iceAuthority = await this.resolveIceServers(userId, {
        sessionId,
        routeMode: fallbackRouteMode,
      });
    } catch {
      if (!this.isSocketStale(socket, socketEpoch)) {
        this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
      }
      return;
    }
    if (this.isSocketStale(socket, socketEpoch)) return;
    if (generation !== this.hooks.daemonGeneration()
      || !this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsRemoteDesktop()) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE, true);
      return;
    }
    const hardIceExpiry = iceAuthority.credentialExpiresAt === undefined
      ? Number.MAX_SAFE_INTEGER
      : iceAuthority.credentialExpiresAt - TURN_SERVICE_DEFAULTS.CREDENTIAL_EXPIRY_SAFETY_MS;
    const expiresAt = Math.min(
      authorizedAt + REMOTE_DESKTOP_LIMITS.ABSOLUTE_LIFETIME_MS,
      hardIceExpiry,
    );
    if (expiresAt <= authorizedAt) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.AUTHORITY_EXPIRED, true);
      return;
    }

    const capability = this.deriveCapability(start.requestId, sessionId);
    const leaseExpiresAt = Math.min(
      authorizedAt + REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS,
      expiresAt,
    );
    const routeGeneration = await this.allocateRouteGeneration(db).catch(() => null);
    if (this.isSocketStale(socket, socketEpoch)) return;
    if (routeGeneration === null) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.INTERNAL_ERROR, true);
      return;
    }
    let registryIdentity: RemoteDesktopRouteRegistryIdentity;
    try {
      registryIdentity = await this.routeRegistry.reserve(db, {
        serverId: this.hooks.serverId(),
        routeId: sessionId,
        routeGeneration,
        now: authorizedAt,
      });
    } catch (error) {
      if (!this.isSocketStale(socket, socketEpoch)) {
        rejectAdmissionError(error);
      }
      return;
    }
    // Allocation/reservation awaits may straddle browser disconnect or a revoke. No PREPARE may borrow the earlier authorization.
    if (this.isSocketStale(socket, socketEpoch)) {
      await this.routeRegistry.close(db, { ...registryIdentity, routeId: sessionId, now: this.now() }).catch(() => {});
      return;
    }
    try { snapshot = await this.refreshAccountAccess(db, userId, snapshot); }
    catch { snapshot = { ...snapshot, access: null }; }
    if (this.isSocketStale(socket, socketEpoch)) {
      await this.routeRegistry.close(db, { ...registryIdentity, routeId: sessionId, now: this.now() }).catch(() => {});
      return;
    }
    access = snapshot.access;
    const changedAccessError = await this.admissionError(access, this.now());
    if (changedAccessError || this.isSocketStale(socket, socketEpoch)) {
      await this.routeRegistry.close(db, { ...registryIdentity, routeId: sessionId, now: this.now() }).catch(() => {});
      if (changedAccessError && !this.isSocketStale(socket, socketEpoch)) {
        this.reject(socket, start.requestId, changedAccessError.error, changedAccessError.retryable);
      }
      return;
    }
    const route = buildAccountRoute({
      currentAccess: access!,
      registryIdentity,
      routeSessionId: sessionId,
      routeCapability: capability,
      routeGenerationNum: generation,
      createdAt: authorizedAt,
      routeExpiresAt: expiresAt,
      routeLeaseExpiresAt: leaseExpiresAt,
    });
    this.routesBySession.set(sessionId, route);
    this.sessionByRequest.set(start.requestId, sessionId);

    // Promote the durable route before PREPARE. Marking it active slightly
    // early is conservative: a concurrent privacy epoch must shield or refuse
    // it. Sending PREPARE while it was still cancellable could start capture
    // after the shell had already concluded that no active route existed.
    try {
      await this.routeRegistry.activate(db, {
        ...registryIdentity,
        routeId: sessionId,
        now: this.now(),
      });
    } catch {
      this.deleteRoute(route, false, 'activation_failed');
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, true);
      return;
    }

    // Revalidation may have removed this pending route or disconnected browser while activate awaited PG. Never resurrect it.
    if (this.routesBySession.get(sessionId) !== route) return;
    if (this.isSocketStale(socket, socketEpoch)) {
      void this.closeRegisteredRoute(route);
      this.deleteRoute(route, false, 'browser_disconnected');
      return;
    }
    try { snapshot = await this.refreshAccountAccess(db, userId, snapshot); }
    catch { snapshot = { ...snapshot, access: null }; }
    if (this.routesBySession.get(sessionId) !== route) return;
    if (this.isSocketStale(socket, socketEpoch)) {
      void this.closeRegisteredRoute(route);
      this.deleteRoute(route, false, 'browser_disconnected');
      return;
    }
    const terminalReason = await this.revalidationFailure(snapshot.access);
    if (terminalReason) { this.failRoute(route, terminalReason, true); return; }
    // Re-check route ownership, controlled runtime readiness, share expiry, daemon and lifetime after async presence wait.
    if (this.routesBySession.get(sessionId) !== route) return;
    const legacyReleaseNow = this.now();
    if ((snapshot.access?.node_role === NODE_ROLE.CONTROLLED && !machineGroupInvalidationReady(db))
      || isAccountAccessExpired(snapshot.access, legacyReleaseNow)) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED, true);
      return;
    }
    if (generation !== this.hooks.daemonGeneration()
      || !this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsRemoteDesktop()) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      return;
    }
    if (route.expiresAt <= legacyReleaseNow) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
      return;
    }
    const latestCeiling = this.accessModeCeiling(snapshot.access!);
    route.actor = { ...route.actor, modeCeiling: latestCeiling };
    if (latestCeiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW) {
      route.mode = REMOTE_DESKTOP_ACCESS_MODE.VIEW;
      route.inputEpoch = 0;
    }

    const authority = {
      requestId: start.requestId,
      sessionId,
      capability,
      expiresAt,
      leaseExpiresAt,
      daemonGeneration: generation,
      mode: route.mode,
      inputEpoch: route.inputEpoch,
      iceServers: iceAuthority.iceServers,
    };
    if (!this.hooks.sendDaemon({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
      routeGeneration: registryIdentity.routeGeneration,
      ...(route.reconnectAttempt > 0 ? { reconnectAttempt: route.reconnectAttempt } : {}),
      ...this.relayCapForPrepare(iceAuthority),
    }, generation)) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      return;
    }
    this.hooks.sendBrowser(socket, {
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      serverTime: this.now(),
      ...this.relayCapForBrowser(iceAuthority),
    });
    this.counters.admitted++;
    this.audit(REMOTE_DESKTOP_AUDIT_EVENT.ADMITTED, route, {
      reconnectAttempt: route.reconnectAttempt,
    });
    if (route.reconnectAttempt > 0) {
      this.audit(REMOTE_DESKTOP_AUDIT_EVENT.RECONNECTING, route, {
        reconnectAttempt: route.reconnectAttempt,
      });
    }
    this.publishCollaborationCounts();
  }

  private async authorizeGuest(
    socket: WebSocket,
    pending: PendingGuestAdmission,
    start: RemoteDesktopStart,
  ): Promise<void> {
    const socketEpoch = this.socketDisconnectEpoch.get(socket) ?? 0;
    if (this.pendingGuestBySocket.get(socket) !== pending || this.isSocketStale(socket, socketEpoch)) {
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.ACCESS_DENIED, false);
      return;
    }
    if (pending.expiresAt <= this.now()) {
      this.expirePendingGuest(socket, pending);
      return;
    }
    const principalId = `guest:${pending.actor.auditId}`;
    this.clearPendingGuestTimer(pending);
    if (this.routesBySession.has(pending.sessionId)) {
      const wasActive = this.hasActiveSessions();
      this.clearPendingGuestTimer(pending);
      this.pendingGuestBySocket.delete(socket);
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.SESSION_LIMIT, false);
      this.notifyIdleIfNeeded(wasActive);
      return;
    }
    if (!this.consumeStartBudget(socket, principalId)
      || this.sessionByRequest.has(start.requestId)
      || this.routesBySession.size >= REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE
      || this.hooks.featureEnabled?.() === false
      || !this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsRemoteDesktop()) {
      this.rejectPendingGuest(socket, pending, start.requestId);
      return;
    }
    const db = this.hooks.database();
    const generation = this.hooks.daemonGeneration();
    if (!db || pending.actor.endpointGeneration !== generation) {
      this.rejectPendingGuest(socket, pending, start.requestId);
      return;
    }

    const stageNow = this.now();
    if (pending.actor.source === REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK) {
      const maxConsentWindowMs = REMOTE_DESKTOP_LINK_LIMITS.CONSENT_DEADLINE_MS + 1_000;
      const consentTtlMs = pending.actor.expiresAt > 0
        ? Math.max(1, Math.min(maxConsentWindowMs, pending.actor.expiresAt - stageNow))
        : maxConsentWindowMs;
      pending.stage = 'awaiting_consent';
      pending.expiresAt = stageNow + consentTtlMs;
      pending.admissionTimer = setTimeout(() => {
        this.expirePendingGuest(socket, pending);
      }, consentTtlMs);
      pending.admissionTimer.unref?.();

      const consentOutcome = await this.hooks.requestAttendedConsent?.({
        actor: pending.actor,
        sessionId: pending.sessionId,
        routeGeneration: pending.registryIdentity.routeGeneration,
        daemonGeneration: generation,
        mode: pending.actor.modeCeiling,
      }).catch(() => 'unavailable' as const) ?? 'unavailable';
      const approved = consentOutcome === true || consentOutcome === 'approved';
      if (this.pendingGuestBySocket.get(socket) !== pending) {
        if (!approved) return;
        this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.CONSENT_CANCELLED, false);
        return;
      }
      if (!approved || generation !== this.hooks.daemonGeneration()) {
        this.rejectPendingGuest(
          socket,
          pending,
          start.requestId,
          consentOutcome === 'timeout'
            ? REMOTE_DESKTOP_ERROR.NEGOTIATION_TIMEOUT
            : consentOutcome === 'cancelled'
              ? REMOTE_DESKTOP_ERROR.CONSENT_CANCELLED
            : consentOutcome === 'unavailable'
              ? REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE
              : REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
        );
        return;
      }
    } else {
      const authTtlMs = pending.actor.expiresAt > 0
        ? Math.max(1, Math.min(REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS, pending.actor.expiresAt - stageNow))
        : REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS;
      pending.stage = 'authorizing';
      pending.expiresAt = Math.max(pending.expiresAt, stageNow + authTtlMs);
      pending.admissionTimer = setTimeout(() => {
        this.expirePendingGuest(socket, pending);
      }, authTtlMs);
      pending.admissionTimer.unref?.();
    }

    const initialMode = pending.actor.modeCeiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW
      ? REMOTE_DESKTOP_ACCESS_MODE.VIEW
      : this.admittedMode();
    let iceAuthority: TurnIceServerAuthority;
    try {
      iceAuthority = await this.resolveIceServers(pending.actor.auditId, {
        sessionId: pending.sessionId,
        routeMode: initialMode,
        ...(pending.clientIp ? { clientIp: pending.clientIp } : {}),
      });
    } catch {
      this.rejectPendingGuest(socket, pending, start.requestId);
      return;
    }
    if (this.pendingGuestBySocket.get(socket) !== pending
      || this.isSocketStale(socket, socketEpoch)
      || generation !== this.hooks.daemonGeneration()
      || !this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsRemoteDesktop()) {
      this.rejectPendingGuest(socket, pending, start.requestId);
      return;
    }
    const now = this.now();
    const hardIceExpiry = iceAuthority.credentialExpiresAt === undefined
      ? Number.MAX_SAFE_INTEGER
      : iceAuthority.credentialExpiresAt - TURN_SERVICE_DEFAULTS.CREDENTIAL_EXPIRY_SAFETY_MS;
    const actorExpiry = pending.actor.expiresAt === 0 ? Number.MAX_SAFE_INTEGER : pending.actor.expiresAt;
    const expiresAt = Math.min(now + REMOTE_DESKTOP_LIMITS.ABSOLUTE_LIFETIME_MS, hardIceExpiry, actorExpiry);
    if (expiresAt <= now) {
      this.rejectPendingGuest(socket, pending, start.requestId);
      return;
    }
    const capability = this.deriveCapability(start.requestId, pending.sessionId);
    const route = this.createRoute({
      requestId: start.requestId,
      sessionId: pending.sessionId,
      socket,
      principalId,
      actor: pending.actor,
      daemonGeneration: generation,
      capability,
      createdAt: now,
      expiresAt,
      leaseExpiresAt: Math.min(now + REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS, expiresAt),
      mode: initialMode,
      // Keep the native PREPARE contract aligned for attended/group viewers:
      // view starts at epoch zero, while control starts with an owned epoch.
      inputEpoch: initialMode === REMOTE_DESKTOP_ACCESS_MODE.VIEW ? 0 : 1,
      reconnectAttempt: start.reconnectAttempt ?? 0,
      registryIdentity: pending.registryIdentity,
    });
    // Insert active route BEFORE removing pendingGuestBySocket so hasActiveSessions()
    // never drops to false transiently during guest promotion.
    this.clearPendingGuestTimer(pending);
    this.routesBySession.set(route.sessionId, route);
    this.pendingGuestBySocket.delete(socket);
    this.guestPrincipalBySocket.set(socket, principalId);
    this.sessionByRequest.set(route.requestId, route.sessionId);
    try {
      await this.routeRegistry.activate(db, {
        ...pending.registryIdentity,
        routeId: route.sessionId,
        now: this.now(),
      });
    } catch {
      this.deleteRoute(route, false, 'activation_failed');
      this.reject(socket, start.requestId, REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, true);
      return;
    }
    if (this.routesBySession.get(route.sessionId) !== route) return;
    if (this.isSocketStale(socket, socketEpoch)) {
      void this.closeRegisteredRoute(route);
      this.deleteRoute(route, false, 'browser_disconnected');
      return;
    }
    if (generation !== this.hooks.daemonGeneration()
      || !this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsRemoteDesktop()) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      return;
    }
    if (route.expiresAt <= this.now()) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
      return;
    }
    const authority = {
      requestId: route.requestId,
      sessionId: route.sessionId,
      capability,
      expiresAt,
      leaseExpiresAt: route.leaseExpiresAt,
      daemonGeneration: generation,
      mode: route.mode,
      inputEpoch: route.inputEpoch,
      iceServers: iceAuthority.iceServers,
    };
    // For attended links this is intentionally after the one-use positive
    // consent hook and durable activation. No pre-consent path dispatches.
    if (!this.hooks.sendDaemon({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
      routeGeneration: pending.registryIdentity.routeGeneration,
      ...(route.reconnectAttempt > 0 ? { reconnectAttempt: route.reconnectAttempt } : {}),
      ...this.relayCapForPrepare(iceAuthority),
    }, generation)) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      return;
    }
    this.hooks.sendBrowser(socket, {
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      serverTime: this.now(),
      ...this.relayCapForBrowser(iceAuthority),
    });
    this.counters.admitted++;
    this.audit(REMOTE_DESKTOP_AUDIT_EVENT.ADMITTED, route);
    this.publishCollaborationCounts();
  }

  /**
   * Why a resolved access row does not permit remote desktop, if it does not.
   *
   * Admission and continuous revalidation ask the same question and only differ
   * in how they report the answer, so they share this one classifier. They used
   * to carry a copy each, and the copies drifted the moment either learned
   * something new — a daemon host was admitted and then terminated seconds later
   * by the revalidation copy, which still applied the controlled-node checks.
   */
  private async accessFault(
    access: ControlledMachineAccessRow | null,
    now: number,
  ): Promise<RemoteDesktopAccessFault | null> {
    if (!access) return 'denied';
    // Controlled nodes expose a read-only remote-desktop surface to an
    // explicit Viewer share. The browser WS is quarantined to the
    // remote-desktop namespace, and accessModeCeiling() keeps input disabled.
    // Full daemons retain the older operator-only account path.
    const controlledNode = access.node_role === NODE_ROLE.CONTROLLED;
    if (!controlledNode && !canOperateControlledMachine(access.access_role)) return 'denied';
    // A normal (FULL) daemon serves remote control from the same native worker,
    // but the controlled-node columns do not describe it: `exec_enabled` is the
    // controlled-node exec switch (and is false on daemon rows predating its
    // default flip), `os` is only recorded at controlled-node enrolment, and
    // `controlled_capabilities` is stored for controlled nodes alone. For a
    // daemon those three facts are instead proven live — it advertises the
    // remote-desktop capability only on win32 with the worker installed, which
    // `daemonSupportsRemoteDesktop()` checks before and after this admission.
    if (isAccountAccessExpired(access, now)) {
      return 'denied';
    }
    if (controlledNode && !access.exec_enabled) return 'exec_disabled';
    // Platform is decided against the advertised profile below, not assumed
    // Windows: a macOS node that advertised a complete v3 profile was refused
    // here as `unsupported_platform` before its capabilities were even read,
    // so no session could ever reach one. Linux joined the same way once and
    // was refused for the same reason -- this early gate, and the platform/os
    // agreement check below, each independently re-decided "which OSes exist"
    // inline instead of asking one owned place, so fixing the gap for macOS
    // here did not fix it for Linux, and had to be fixed again later. Both
    // gates now defer to shared/remote-desktop-platform.ts's own mapping.
    if (controlledNode && !isRemoteDesktopSupportedControlledNodeOs(access.os)) {
      return 'unsupported_platform';
    }
    const presence = await resolveEffectivePresenceState({
      serverId: access.id,
      dbNodeId: access.node_id,
      dbStatus: access.status,
      dbLastHeartbeatAt: access.last_heartbeat_at,
      now,
    });
    if (!presence.online) {
      return 'offline';
    }
    if (controlledNode) {
      const capabilities = validateControlledNodeCapabilities(access.controlled_capabilities);
      // The resolved profile is the authority -- it already accepts the legacy
      // Windows v2 token and the cross-platform v3 profile. Requiring the
      // Windows token on top made every non-Windows node fail here.
      const profile = capabilities.ok ? resolveRemoteDesktopSessionProfile(capabilities.value) : null;
      if (!profile) return 'capability';
      if (access.os !== controlledNodeOsForRemoteDesktopPlatform(profile.platform)) return 'unsupported_platform';
    }
    return null;
  }

  private async admissionError(
    access: ControlledMachineAccessRow | null,
    now: number,
  ): Promise<{ error: string; retryable: boolean } | null> {
    switch (await this.accessFault(access, now)) {
      case 'denied': return { error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED, retryable: false };
      case 'exec_disabled': return { error: REMOTE_DESKTOP_ERROR.EXECUTION_DISABLED, retryable: false };
      case 'unsupported_platform': return { error: REMOTE_DESKTOP_ERROR.UNSUPPORTED_PLATFORM, retryable: false };
      case 'offline': return { error: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE, retryable: true };
      case 'capability': return { error: REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE, retryable: true };
      default: return null;
    }
  }

  private async forwardBrowserSignal(
    socket: WebSocket,
    principalId: string,
    message: Exclude<RemoteDesktopBrowserMessage, RemoteDesktopStart>,
  ): Promise<void> {
    const route = this.routesBySession.get(message.sessionId);
    if (!route
      || route.requestId !== message.requestId
      || route.socket !== socket
      || route.principalId !== principalId
      || route.daemonSuspended
      || route.daemonGeneration !== this.hooks.daemonGeneration()
      || route.expiresAt <= this.now()
      || !capabilityMatches(route, message.capability)) {
      this.counters.dropped++;
      this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY, false);
      return;
    }

    if (message.type === REMOTE_DESKTOP_MSG.CANCEL || message.type === REMOTE_DESKTOP_MSG.STOP) {
      // Aggregate byte counts are browser diagnostics metadata only. Never
      // forward them into the worker command surface, whose STOP envelope stays
      // exact and content-independent.
      const awaitTerminal = this.shouldAwaitDaemonTerminalForRoute(route, true);
      this.hooks.sendDaemon({
        type: message.type,
        requestId: message.requestId,
        sessionId: message.sessionId,
        capability: message.capability,
      }, route.daemonGeneration);
      this.hooks.sendBrowser(socket, {
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        requestId: route.requestId,
        sessionId: route.sessionId,
        capability: message.capability,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER,
      });
      this.audit(REMOTE_DESKTOP_AUDIT_EVENT.STOPPED, route, {
        controllerRequested: true,
        ...(message.type === REMOTE_DESKTOP_MSG.STOP
          ? { stopOrigin: message.stopOrigin }
          : { cancelBeforeConnect: true }),
        ...(message.type === REMOTE_DESKTOP_MSG.STOP
          && message.aggregateBytesReceived !== undefined
          ? { aggregateBytesReceived: message.aggregateBytesReceived }
          : {}),
      });
      this.deleteRoute(route, awaitTerminal, message.type === REMOTE_DESKTOP_MSG.STOP ? message.stopOrigin : 'cancelled');
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.MODE_SET) {
      if (route.actor.modeCeiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW
        && message.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
        this.counters.dropped++;
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.ACCESS_DENIED, false);
        return;
      }
      if (!this.consumeModeBudget(route)) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR, true);
        return;
      }
      const changed = message.mode !== route.mode;
      if (changed) {
        route.inputEpoch++;
        route.mode = message.mode;
      }
      const state = this.modeState(route);
      if (!this.hooks.sendDaemon(state, route.daemonGeneration)) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
        return;
      }
      if (changed) {
        this.publishCollaborationCounts();
      }
      // Worker echoes the applied MODE_STATE before the Web captures input.
      return;
    }
    if (!this.consumeSignalBudget(route)) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR, true);
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.OFFER) {
      if (route.offerCount > REMOTE_DESKTOP_LIMITS.MAX_ICE_RESTARTS) {
        this.counters.dropped++;
        this.sendError(socket, message.requestId, REMOTE_DESKTOP_ERROR.INVALID_REQUEST, false);
        return;
      }
      const iceRestartAttempt = route.offerCount;
      // ICE candidate budgets are per offer/generation, not per logical
      // viewer route. Preserve candidates that may have gathered before the
      // initial offer, but reset both directions before each later offer;
      // otherwise a healthy shared viewer that recovers through enough ICE
      // restarts is terminated as protocol_error despite each generation
      // staying within the bounded flood limit.
      if (iceRestartAttempt > 0) {
        route.browserIceCandidates = 0;
        route.daemonIceCandidates = 0;
      }
      route.offerCount++;
      if (iceRestartAttempt > 0) {
        await this.renewLease(route);
        if (this.routesBySession.get(route.sessionId) !== route
          || route.leaseExpiresAt <= this.now()
          || route.daemonGeneration !== this.hooks.daemonGeneration()) {
          return;
        }
        if (route.inputEpoch === Number.MAX_SAFE_INTEGER) {
          this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR, true);
          return;
        }
        route.inputEpoch += 1;
        route.workerInputEnabled = false;
        route.auditedInputEnabled = false;
        if (!this.hooks.sendDaemon(this.modeState(route), route.daemonGeneration)) {
          this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
          return;
        }
        this.audit(REMOTE_DESKTOP_AUDIT_EVENT.RECONNECTING, route, {
          iceRestartAttempt,
          inputEpoch: route.inputEpoch,
        });
      }
      route.state = REMOTE_DESKTOP_STATE.CONNECTING;
    } else if (message.type === REMOTE_DESKTOP_MSG.ICE
      && isRemoteDesktopEndOfCandidates(message.candidate)) {
      // JSEP's end-of-candidates marker: a candidate event carrying an empty
      // candidate line, which Firefox emits and Chromium does not. It names
      // no address, so there is nothing to forward and nothing to count --
      // and it is emphatically not a malformed message worth ending the
      // session over, which is what it used to be treated as.
      this.counters.dropped++;
      return;
    } else {
      route.browserIceCandidates++;
      if (route.browserIceCandidates > REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR, true);
        return;
      }
    }
    if (!this.hooks.sendDaemon(message as unknown as Record<string, unknown>, route.daemonGeneration)) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
    }
  }

  private createRoute(input: {
    requestId: string;
    sessionId: string;
    socket: WebSocket;
    actor: RemoteDesktopActor;
    principalId: string;
    userId?: string;
    accessRole?: MachineAccessRole;
    daemonGeneration: number;
    capability: string;
    rawCapability?: string;
    createdAt: number;
    expiresAt: number;
    leaseExpiresAt: number;
    mode: RemoteDesktopAccessMode;
    inputEpoch: number;
    reconnectAttempt: number;
    registryIdentity: RemoteDesktopRouteRegistryIdentity;
    peerConnected?: boolean;
    initialState?: string;
  }): RemoteDesktopRoute {
    const route = {} as RemoteDesktopRoute;
    const peerConnected = Boolean(input.peerConnected);
    Object.assign(route, {
      ...input,
      capabilityHash: hashCapability(input.capability),
      daemonSuspended: false,
      browserDetached: false,
      state: input.initialState ?? (peerConnected ? REMOTE_DESKTOP_STATE.DIRECT : REMOTE_DESKTOP_STATE.PREPARING),
      browserIceCandidates: 0,
      daemonIceCandidates: 0,
      signalWindowStartedAt: input.createdAt,
      signalWindowCount: 0,
      modeWindowStartedAt: input.createdAt,
      modeWindowCount: 0,
      offerCount: 0,
      answerCount: 0,
      revalidationPromise: null,
      statusReceived: peerConnected,
      workerInputEnabled: peerConnected && input.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      auditedInputEnabled: false,
      connectionRoute: undefined,
      registryCloseStarted: false,
      browserReconnectTimer: null,
      autoUnlockNotified: false,
      releaseEventEmitted: false,
    });
    route.negotiationTimer = peerConnected
      ? this.timer(() => {}, 0)
      : this.timer(() => {
        if (this.routesBySession.get(route.sessionId) === route) {
          this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT, true);
        }
      }, REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS);
    if (peerConnected) clearTimeout(route.negotiationTimer);
    route.absoluteTimer = this.timer(() => {
      if (this.routesBySession.get(route.sessionId) === route) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
      }
    }, Math.max(0, input.expiresAt - this.now()));
    route.leaseTimer = this.scheduleLeaseExpiry(route);
    route.renewalTimer = setInterval(() => { void this.renewLease(route); }, REMOTE_DESKTOP_LIMITS.LEASE_RENEW_INTERVAL_MS);
    route.renewalTimer.unref?.();
    return route;
  }

  private async renewLease(route: RemoteDesktopRoute): Promise<void> {
    if (this.routesBySession.get(route.sessionId) !== route) return;
    if (route.revalidationPromise) {
      await route.revalidationPromise;
      return;
    }
    const operation = this.renewLeaseExclusive(route);
    route.revalidationPromise = operation;
    try {
      await operation;
    } finally {
      if (route.revalidationPromise === operation) route.revalidationPromise = null;
    }
  }

  private async renewLeaseExclusive(route: RemoteDesktopRoute): Promise<void> {
    if (route.daemonSuspended) return;
    if (this.hooks.featureEnabled?.() === false) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE, true);
      return;
    }
    if (route.daemonGeneration !== this.hooks.daemonGeneration()
      || !this.hooks.daemonAvailable()
      || !this.hooks.daemonSupportsRemoteDesktop()) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      return;
    }
    const db = this.hooks.database();
    if (!db) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED, true);
      return;
    }
    if (route.actor.source === REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT) {
      let access: ControlledMachineAccessRow | null = null;
      try {
        access = (await this.resolveStableAccountAccess(db, route.actor.userId, this.now())).access;
      } catch {
        // Fail closed below.
      }
      if (this.routesBySession.get(route.sessionId) !== route) return;
      const terminalReason = await this.revalidationFailure(access);
      if (terminalReason) {
        this.failRoute(route, terminalReason, true);
        return;
      }
      // A live session is bound to the role that admitted it. A participant
      // downgraded to Viewer must reconnect to receive a read-only session;
      // silently mutating an existing route would retain stale authority and
      // makes revocation/expiry indistinguishable from a harmless mode change.
      if (route.accessRole !== undefined && route.accessRole !== access!.access_role) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED, true);
        return;
      }
      // The execute grant can be revoked (or the role downgraded) while the route lives: CONTROL ends at this revalidation, exactly as
      // the exec switch ends the route.
      const ceiling = this.accessModeCeiling(access!);
      if (route.actor.modeCeiling !== ceiling) route.actor = { ...route.actor, modeCeiling: ceiling };
      if (ceiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW && route.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
        route.mode = REMOTE_DESKTOP_ACCESS_MODE.VIEW;
        route.inputEpoch += 1;
        if (!this.hooks.sendDaemon(this.modeState(route), route.daemonGeneration)) {
          this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
          return;
        }
      }
    } else {
      let current: RemoteDesktopActor | null = null;
      try {
        current = await this.hooks.resolveGuestActor?.(route.actor, this.now()) ?? null;
      } catch { current = null; }
      if (this.routesBySession.get(route.sessionId) !== route) return;
      if (!current || current.endpointGeneration !== route.daemonGeneration
        || !isRemoteDesktopActorRenewable(route.actor, current, this.now())) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED, true);
        return;
      }
      route.actor = current;
      if (current.modeCeiling === REMOTE_DESKTOP_ACCESS_MODE.VIEW
        && route.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
        route.mode = REMOTE_DESKTOP_ACCESS_MODE.VIEW;
        route.inputEpoch += 1;
        if (!this.hooks.sendDaemon(this.modeState(route), route.daemonGeneration)) {
          this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
          return;
        }
      }
      if (current.expiresAt !== 0 && current.expiresAt < route.expiresAt) {
        route.expiresAt = current.expiresAt;
        clearTimeout(route.absoluteTimer);
        route.absoluteTimer = this.timer(() => {
          if (this.routesBySession.get(route.sessionId) === route) {
            this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
          }
        }, Math.max(0, route.expiresAt - this.now()));
      }
    }
    const now = this.now();
    const nextLease = Math.min(now + REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS, route.expiresAt);
    if (nextLease <= now) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED, true);
      return;
    }
    const capability = this.routeCapability(route);
    if (!this.hooks.sendDaemon({
      type: REMOTE_DESKTOP_MSG.LEASE,
      requestId: route.requestId,
      sessionId: route.sessionId,
      capability,
      leaseExpiresAt: nextLease,
      daemonGeneration: route.daemonGeneration,
      routeGeneration: route.registryIdentity.routeGeneration,
      mode: route.mode,
      inputEpoch: route.inputEpoch,
    }, route.daemonGeneration)) {
      this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED, false);
      return;
    }
    route.leaseExpiresAt = nextLease;
    clearTimeout(route.leaseTimer);
    route.leaseTimer = this.scheduleLeaseExpiry(route);
  }

  /** One live permission class for account START/reservation/activation and renewal; notifications are not a prerequisite. */
  private async resolveStableAccountAccess(db: Database, userId: string, now: number): Promise<{
    access: ControlledMachineAccessRow | null; epoch: number; revision: number;
  }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const epoch = this.authorizationEpoch;
      const before = await machineGroupInvalidationRevision(db);
      const access = await (this.hooks.resolveAccess ?? resolveRemoteDesktopHostAccess)(db, userId, this.hooks.serverId(), now);
      const revision = await machineGroupInvalidationRevision(db);
      if (access?.node_role === NODE_ROLE.CONTROLLED && !machineGroupInvalidationReady(db)) {
        return { access: null, epoch, revision };
      }
      if (epoch === this.authorizationEpoch && before === revision) return { access, epoch, revision };
    }
    return { access: null, epoch: this.authorizationEpoch, revision: -1 };
  }

  private async refreshAccountAccess(db: Database, userId: string,
    snapshot: { access: ControlledMachineAccessRow | null; epoch: number; revision: number },
  ): Promise<typeof snapshot> {
    if (snapshot.access?.node_role === NODE_ROLE.CONTROLLED && !machineGroupInvalidationReady(db)) return { ...snapshot, access: null };
    const revision = await machineGroupInvalidationRevision(db);
    return snapshot.epoch === this.authorizationEpoch && snapshot.revision === revision
      ? snapshot : this.resolveStableAccountAccess(db, userId, this.now());
  }

  private async revalidationFailure(access: ControlledMachineAccessRow | null): Promise<RemoteDesktopTerminalReason | null> {
    switch (await this.accessFault(access, this.now())) {
      case 'denied': return REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED;
      case 'exec_disabled': return REMOTE_DESKTOP_TERMINAL_REASON.EXECUTION_DISABLED;
      case 'unsupported_platform': return REMOTE_DESKTOP_TERMINAL_REASON.UNSUPPORTED_PLATFORM;
      case 'offline':
      case 'capability': return REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE;
      default: return null;
    }
  }

  private consumeStartBudget(socket: WebSocket, userId: string): boolean {
    const now = this.now();
    const cutoff = now - 60_000;
    const socketRecent = (this.startsBySocket.get(socket) ?? [])
      .filter((value) => value > cutoff);
    const userRecent = (this.startsByUser.get(userId) ?? [])
      .filter((value) => value > cutoff);
    const machineRecent = this.machineStarts.filter((value) => value > cutoff);
    this.startsBySocket.set(socket, socketRecent);
    this.startsByUser.set(userId, userRecent);
    this.machineStarts = machineRecent;
    if (socketRecent.length >= REMOTE_DESKTOP_LIMITS.MAX_STARTS_PER_MINUTE
      || userRecent.length >= REMOTE_DESKTOP_LIMITS.MAX_STARTS_PER_USER_PER_MINUTE
      || machineRecent.length >= REMOTE_DESKTOP_LIMITS.MAX_STARTS_PER_MACHINE_PER_MINUTE) {
      return false;
    }
    socketRecent.push(now);
    userRecent.push(now);
    machineRecent.push(now);
    return true;
  }

  private consumeSignalBudget(route: RemoteDesktopRoute): boolean {
    const now = this.now();
    if (now - route.signalWindowStartedAt >= 60_000) {
      route.signalWindowStartedAt = now;
      route.signalWindowCount = 0;
    }
    if (now - this.machineSignalWindowStartedAt >= 60_000) {
      this.machineSignalWindowStartedAt = now;
      this.machineSignalWindowCount = 0;
    }
    route.signalWindowCount++;
    this.machineSignalWindowCount++;
    return route.signalWindowCount <= REMOTE_DESKTOP_LIMITS.MAX_SIGNALING_PER_MINUTE
      && this.machineSignalWindowCount
        <= REMOTE_DESKTOP_LIMITS.MAX_SIGNALING_PER_MACHINE_PER_MINUTE;
  }

  private consumeModeBudget(route: RemoteDesktopRoute): boolean {
    const now = this.now();
    if (now - route.modeWindowStartedAt >= 60_000) {
      route.modeWindowStartedAt = now;
      route.modeWindowCount = 0;
    }
    route.modeWindowCount++;
    return route.modeWindowCount <= REMOTE_DESKTOP_LIMITS.MAX_MODE_CHANGES_PER_MINUTE;
  }

  private scheduleLeaseExpiry(route: RemoteDesktopRoute): ReturnType<typeof setTimeout> {
    return this.timer(() => {
      if (this.routesBySession.get(route.sessionId) === route
        && route.leaseExpiresAt <= this.now()) {
        this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.LEASE_EXPIRED, true);
      }
    }, Math.max(0, route.leaseExpiresAt - this.now()));
  }

  private timer(callback: () => void, delay: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(callback, delay);
    timer.unref?.();
    return timer;
  }

  private findRoute(requestId: unknown, sessionId: unknown): RemoteDesktopRoute | undefined {
    if (typeof sessionId === 'string') return this.routesBySession.get(sessionId);
    if (typeof requestId !== 'string') return undefined;
    const resolvedSession = this.sessionByRequest.get(requestId);
    return resolvedSession ? this.routesBySession.get(resolvedSession) : undefined;
  }

  /**
   * The relay's ceiling for PREPARE -- only to nodes that advertise they can
   * accept it: older nodes and workers reject unknown PREPARE keys outright,
   * which would fail the whole session.
   */
  private relayCapForPrepare(ice: TurnIceServerAuthority): { relayBitrateCapBps?: number } {
    if (ice.relayBitrateCapBps === undefined) return {};
    const capabilities = this.hooks.daemonRemoteDesktopCapabilities?.() ?? [];
    return capabilities.includes(REMOTE_DESKTOP_RELAY_CAP_CAPABILITY)
      ? { relayBitrateCapBps: ice.relayBitrateCapBps }
      : {};
  }

  /** The relay's ceiling for the browser (badge / greyed options). */
  private relayCapForBrowser(ice: TurnIceServerAuthority): { relayBitrateCapBps?: number } {
    return ice.relayBitrateCapBps === undefined ? {} : { relayBitrateCapBps: ice.relayBitrateCapBps };
  }

  private routeCapability(route: RemoteDesktopRoute): string {
    return route.rawCapability ?? this.deriveCapability(route.requestId, route.sessionId);
  }

  private deriveCapability(requestId: string, sessionId: string): string {
    return createHmac('sha256', this.capabilityKey)
      .update(`${requestId}\0${sessionId}`, 'utf8')
      .digest('base64url');
  }

  private allocateRouteGeneration(db: Database): Promise<number> {
    return this.hooks.allocateRouteGeneration?.(db)
      ?? allocateRemoteDesktopRouteGeneration(db);
  }

  private modeState(route: RemoteDesktopRoute): Record<string, unknown> {
    return {
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      requestId: route.requestId,
      sessionId: route.sessionId,
      capability: this.routeCapability(route),
      mode: route.mode,
      inputEpoch: route.inputEpoch,
      reason: route.inputEpoch === 0
        ? REMOTE_DESKTOP_MODE_REASON.INITIAL
        : REMOTE_DESKTOP_MODE_REASON.USER_SELECTED,
    };
  }

  private stopDaemon(route: RemoteDesktopRoute): void {
    this.hooks.sendDaemon({
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId: route.requestId,
      sessionId: route.sessionId,
      capability: this.routeCapability(route),
    }, route.daemonGeneration);
  }

  private shouldAwaitDaemonTerminalForRoute(
    route: RemoteDesktopRoute,
    stopDaemon: boolean,
    reason?: RemoteDesktopTerminalReason,
  ): boolean {
    if (!stopDaemon || reason === REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED) return false;
    if (!this.hooks.daemonAvailable() || route.daemonSuspended) return false;
    if (route.daemonGeneration !== this.hooks.daemonGeneration()) return false;
    const now = this.now();
    return route.expiresAt > now && route.leaseExpiresAt > now;
  }

  private failRoute(route: RemoteDesktopRoute, reason: RemoteDesktopTerminalReason, stopDaemon: boolean): void {
    if (this.routesBySession.get(route.sessionId) !== route) return;
    if (reason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED
      || reason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED) {
      route.revokeFlashRecovery = true;
    }
    const awaitTerminal = this.shouldAwaitDaemonTerminalForRoute(route, stopDaemon, reason);
    if (stopDaemon) this.stopDaemon(route);
    this.hooks.sendBrowser(route.socket, {
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: route.requestId,
      sessionId: route.sessionId,
      capability: this.routeCapability(route),
      reason,
    });
    this.audit(
      reason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED
        ? REMOTE_DESKTOP_AUDIT_EVENT.REVOKED
        : REMOTE_DESKTOP_AUDIT_EVENT.FAILED,
      route,
      {
        reason,
        state: route.state,
        offerCount: route.offerCount,
        answerCount: route.answerCount,
        browserIceCandidates: route.browserIceCandidates,
        daemonIceCandidates: route.daemonIceCandidates,
      },
    );
    this.deleteRoute(route, awaitTerminal, reason);
  }

  private countActiveRoutes(socket: WebSocket, userId: string): {
    total: number;
    socketCount: number;
    userCount: number;
  } {
    let socketCount = 0;
    let userCount = 0;
    for (const route of this.routesBySession.values()) {
      if (route.socket === socket) socketCount++;
      if (route.userId === userId) userCount++;
    }
    return { total: this.routesBySession.size, socketCount, userCount };
  }

  private machineRouteLimitReached(total: number): boolean {
    return total >= REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE
      || total >= REMOTE_DESKTOP_LIMITS.MAX_PEER_CONNECTIONS_PER_WORKER
      || total >= REMOTE_DESKTOP_LIMITS.MAX_TURN_ALLOCATIONS_PER_MACHINE;
  }

  private async evictDetachedRoutesForLimits(socket: WebSocket, userId: string): Promise<void> {
    const detachedForUser = [...this.routesBySession.values()]
      .filter((route) => route.browserDetached && route.userId === userId)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (detachedForUser.length === 0) return;

    const closePromises: Promise<void>[] = [];
    for (const stale of detachedForUser) {
      const counts = this.countActiveRoutes(socket, userId);
      const overUser = counts.userCount >= REMOTE_DESKTOP_LIMITS.MAX_PER_USER;
      const overMachine = this.machineRouteLimitReached(counts.total);
      if (!overUser && !overMachine) break;
      const awaitTerminal = this.shouldAwaitDaemonTerminalForRoute(stale, true);
      this.stopDaemon(stale);
      closePromises.push(this.closeRegisteredRoute(stale));
      this.deleteRoute(stale, awaitTerminal, 'evicted_for_new_start');
      this.audit(REMOTE_DESKTOP_AUDIT_EVENT.STOPPED, stale, {
        browserDisconnected: true,
        evictedForNewStart: true,
      });
    }
    if (closePromises.length > 0) {
      await Promise.all(closePromises);
    }
  }

  private deleteRoute(route: RemoteDesktopRoute, awaitDaemonTerminal = false, reason?: string): void {
    const wasActive = this.hasActiveSessions();
    if (!route.releaseEventEmitted) {
      route.releaseEventEmitted = true;
      this.emitIceRelayEvent({
        kind: 'route_released',
        userId: route.userId ?? route.actor.auditId,
        serverId: this.hooks.serverId(),
        sessionId: route.sessionId,
        routeGeneration: route.registryIdentity.routeGeneration,
        ...(reason ? { reason } : {}),
      });
    }
    if (awaitDaemonTerminal) {
      const now = this.now();
      const ttlMs = Math.min(route.expiresAt, route.leaseExpiresAt) - now;
      if (ttlMs > 0) {
        const existing = this.reattachableRoutes.get(route.sessionId);
        if (existing) this.clearReattachableEntry(route.sessionId, existing);
        const entry: ReattachableRouteEntry = {
          summary: {
            sessionId: route.sessionId,
            requestId: route.requestId,
            capability: this.routeCapability(route),
            expiresAt: route.expiresAt,
            leaseExpiresAt: route.leaseExpiresAt,
            mode: route.mode,
            inputEpoch: route.inputEpoch,
            ...(route.registryIdentity.routeGeneration > 0
              ? { routeGeneration: route.registryIdentity.routeGeneration }
              : {}),
          },
          capabilityHash: Buffer.from(route.capabilityHash),
          daemonGeneration: route.daemonGeneration,
          expiresAt: route.expiresAt,
          leaseExpiresAt: route.leaseExpiresAt,
          expiryTimer: null,
          terminating: true,
        };
        entry.expiryTimer = setTimeout(() => {
          if (this.reattachableRoutes.get(route.sessionId) !== entry) return;
          this.clearReattachableEntry(route.sessionId, entry);
          if (!this.hasActiveSessions()) {
            this.hooks.onIdle?.();
          }
        }, ttlMs);
        entry.expiryTimer.unref?.();
        this.reattachableRoutes.set(route.sessionId, entry);
      }
    }
    void this.closeRegisteredRoute(route);
    if (route.browserReconnectTimer) clearTimeout(route.browserReconnectTimer);
    route.browserReconnectTimer = null;
    clearTimeout(route.negotiationTimer);
    clearTimeout(route.absoluteTimer);
    clearTimeout(route.leaseTimer);
    clearInterval(route.renewalTimer);
    this.latestResumeSeqBySession.delete(route.sessionId);
    this.routesBySession.delete(route.sessionId);
    if (this.sessionByRequest.get(route.requestId) === route.sessionId) {
      this.sessionByRequest.delete(route.requestId);
    }
    route.capabilityHash.fill(0);
    this.counters.terminated++;
    this.publishCollaborationCounts();
    this.notifyIdleIfNeeded(wasActive);
  }

  private closeRegisteredRoute(route: RemoteDesktopRoute): Promise<void> {
    if (route.registryCloseStarted) return Promise.resolve();
    route.registryCloseStarted = true;
    const db = this.hooks.database();
    if (!db) return Promise.resolve();
    return this.routeRegistry.close(db, {
      ...route.registryIdentity,
      routeId: route.sessionId,
      now: this.now(),
      ...(route.revokeFlashRecovery ? { revokeFlashRecovery: true } : {}),
    }).catch(() => {
      // A missed close stays fail-closed in durable state. Record only bounded
      // identifiers; recovery/reconciliation must never reopen admission based
      // on process-local belief.
      this.hooks.audit?.(REMOTE_DESKTOP_AUDIT_EVENT.FAILED, {
        serverId: this.hooks.serverId(),
        sessionId: route.sessionId,
        reason: 'route_registry_close_failed',
      });
    });
  }

  private publishCollaborationCounts(excludeSessionId?: string): void {
    const stats = this.stats();
    for (const route of this.routesBySession.values()) {
      if (route.browserDetached || !route.statusReceived || route.sessionId === excludeSessionId) continue;
      this.hooks.sendBrowser(route.socket, {
        type: REMOTE_DESKTOP_MSG.STATUS,
        requestId: route.requestId,
        sessionId: route.sessionId,
        capability: this.routeCapability(route),
        mode: route.mode,
        inputEpoch: route.inputEpoch,
        state: route.state,
        ...(route.connectionRoute === undefined ? {} : { route: route.connectionRoute }),
        ...(route.selectedDisplayId === undefined
          ? {}
          : { selectedDisplayId: route.selectedDisplayId }),
        ...(route.layoutRevision === undefined
          ? {}
          : { layoutRevision: route.layoutRevision }),
        inputEnabled: route.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
          && route.workerInputEnabled,
        viewerCount: stats.active,
        controllerCount: stats.controlling,
      });
    }
  }

  private reject(socket: WebSocket, requestId: string, error: string, retryable: boolean): void {
    this.counters.rejected++;
    this.sendError(socket, requestId, error, retryable);
  }

  private rejectPendingGuest(
    socket: WebSocket,
    pending: PendingGuestAdmission,
    requestId: string,
    error: string = REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
  ): void {
    const wasActive = this.hasActiveSessions();
    this.clearPendingGuestTimer(pending);
    if (this.pendingGuestBySocket.get(socket) === pending) {
      this.pendingGuestBySocket.delete(socket);
    }
    this.closePendingGuest(pending);
    this.reject(socket, requestId, error, false);
    this.notifyIdleIfNeeded(wasActive);
  }

  private closePendingGuest(
    pending: PendingGuestAdmission,
    cancellationCause?: 'browser_disconnect' | 'authority_revoked' | 'privacy_epoch',
  ): void {
    if (cancellationCause) {
      void this.hooks.cancelPendingGuestConsent?.(
        pending.actor,
        cancellationCause,
      ).catch(() => {});
    }
    const db = this.hooks.database();
    if (!db) return;
    void this.routeRegistry.close(db, {
      ...pending.registryIdentity,
      routeId: pending.sessionId,
      now: this.now(),
    }).catch(() => {});
  }

  private sendError(socket: WebSocket, requestId: string, error: string, retryable: boolean): void {
    this.hooks.sendBrowser(socket, {
      type: REMOTE_DESKTOP_MSG.ERROR,
      requestId,
      error,
      retryable,
    });
  }

  private auditRequest(userId: string): void {
    if (!this.consumeAuditBudget()) return;
    this.hooks.audit?.(REMOTE_DESKTOP_AUDIT_EVENT.REQUESTED, {
      serverId: this.hooks.serverId(),
      userId,
    });
  }

  private audit(
    event: string,
    route: RemoteDesktopRoute,
    extra: Readonly<Record<string, string | number | boolean>> = {},
  ): void {
    if (!this.consumeAuditBudget()) return;
    this.hooks.audit?.(event, {
      serverId: this.hooks.serverId(),
      actorSource: route.actor.source,
      actorAuditId: route.actor.auditId,
      ...(route.userId === undefined ? {} : { userId: route.userId }),
      ...(route.accessRole === undefined ? {} : { role: route.accessRole }),
      daemonGeneration: route.daemonGeneration,
      durationMs: Math.max(0, this.now() - route.createdAt),
      ...extra,
    });
  }

  private consumeAuditBudget(): boolean {
    const now = this.now();
    if (now - this.auditWindowStartedAt >= 60_000) {
      this.auditWindowStartedAt = now;
      this.auditWindowCount = 0;
    }
    this.auditWindowCount++;
    return this.auditWindowCount
      <= REMOTE_DESKTOP_LIMITS.MAX_AUDITS_PER_MACHINE_PER_MINUTE;
  }

  private async resolveIceServers(
    userId: string,
    context?: Omit<RemoteDesktopIceServerRequestContext, 'userId' | 'serverId'>,
  ): Promise<TurnIceServerAuthority> {
    return await this.hooks.iceServers(userId, {
      userId,
      serverId: this.hooks.serverId(),
      ...context,
    });
  }

  private emitIceRelayEvent(event: RemoteDesktopIceRelayLifecycleEvent): void {
    try {
      const pending = this.hooks.onIceRelayEvent?.(event);
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        void (pending as Promise<void>).catch(() => {});
      }
    } catch {
      // Telemetry is best-effort and must never break route lifecycle handling.
    }
  }

  private isSocketStale(socket: WebSocket, entryEpoch: number): boolean {
    return (this.socketDisconnectEpoch.get(socket) ?? 0) !== entryEpoch
      || (typeof socket.readyState === 'number' && socket.readyState !== 1);
  }

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }
}

function remoteDesktopRouteAuthorityTransitionMatches(
  identity: RemoteDesktopRouteRegistryIdentity,
  event: RemoteDesktopOutboxEvent,
): boolean {
  const authority = identity.authority;
  if (event.authorityKind === REMOTE_DESKTOP_OUTBOX_AUTHORITY_KIND.PASSWORD) {
    return authority.actorSource === REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD
      && authority.actorAuditId === event.actorAuditId
      && authority.sessionAuditId === event.sessionAuditId
      && authority.passwordGeneration < event.passwordGeneration;
  }
  if (authority.actorSource !== REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK
    && authority.actorSource !== REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK) return false;
  if (authority.actorAuditId !== event.actorAuditId
    || authority.commitRevision > event.commitRevision) return false;
  if (event.effect === REMOTE_DESKTOP_OUTBOX_EFFECT.DOWNGRADE) {
    return authority.authorityGeneration < event.authorityGeneration
      && authority.expiryRevision <= event.expiryRevision;
  }
  if (event.effect === REMOTE_DESKTOP_OUTBOX_EFFECT.DEADLINE_UPDATE) {
    return authority.authorityGeneration === event.authorityGeneration
      && authority.expiryRevision < event.expiryRevision;
  }
  return authority.authorityGeneration <= event.authorityGeneration
    && authority.expiryRevision <= event.expiryRevision;
}

function remoteDesktopOutboxAuthorityMatches(
  event: RemoteDesktopOutboxEvent,
  authority: RemoteDesktopGuestOutboxAuthorityMatch,
): boolean {
  if (!authority
    || event.authorityKind !== authority.authorityKind
    || event.actorAuditId !== authority.actorAuditId) return false;
  if (event.authorityKind === REMOTE_DESKTOP_OUTBOX_AUTHORITY_KIND.PASSWORD) {
    return authority.authorityKind === REMOTE_DESKTOP_OUTBOX_AUTHORITY_KIND.PASSWORD
      && event.sessionAuditId === authority.sessionAuditId
      && event.passwordGeneration === authority.passwordGeneration;
  }
  return authority.authorityKind === REMOTE_DESKTOP_OUTBOX_AUTHORITY_KIND.LINK
    && event.authorityGeneration === authority.authorityGeneration
    && event.expiryRevision === authority.expiryRevision
    && event.commitRevision === authority.commitRevision;
}
