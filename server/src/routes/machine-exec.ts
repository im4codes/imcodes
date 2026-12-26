import { Hono, type Context } from 'hono';
import { randomBytes, createHash } from 'node:crypto';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { resolveAuthCached, resolveAuthOutcomeFresh } from '../security/authorization.js';
import {
  settleMachineExecAuditIntent,
  stageMachineExecAuditIntent,
  type MachineExecAuditHandle,
} from '../security/machine-exec-audit.js';
import logger from '../util/logger.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import {
  registerPendingExec,
  cancelPendingExec,
  registerPendingExecList,
  cancelPendingExecList,
  registerPendingExecStop,
  cancelPendingExecStop,
} from '../ws/machine-exec-registry.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../../shared/daemon-events.js';
import {
  NODE_ROLE,
  encodeMachineExecHttpEnvelope,
  encodeMachineExecHttpStreamChunk,
  encodeMachineExecHttpStreamResult,
  MACHINE_EXEC_HTTP_ENVELOPE_VERSION,
  MACHINE_EXEC_HTTP_PROTOCOL,
  MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES,
  MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE,
  utf8ByteLength,
  validateMachineExecFrame,
  validateMachineExecListFrame,
  validateMachineExecListResultFrame,
  validateMachineExecResultFrame,
  validateMachineExecStopFrame,
  validateMachineExecStopResultFrame,
  REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
  REMOTE_EXEC_MAX_TIMEOUT_MS,
  type MachineExecFrame,
  type MachineExecHttpEnvelope,
  type MachineExecHttpReason,
  type MachineExecListFrame,
  type MachineExecListResultFrame,
  type MachineExecStopFrame,
  type MachineExecStopResultFrame,
  type RemoteExecOutputChunk,
  type RemoteExecOutcome,
  type RemoteExecResult,
} from '../../../shared/remote-exec.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import { admitMachineActionFresh, isTurnAuthorityGrantActive } from '../share/shared-machine-authority.js';
import {
  MachineAdmissionCacheOverloadedError,
  MachineAdmissionCacheStaleError,
  MACHINE_ADMISSION_DB_GLOBAL_SCOPE,
  captureMachineAdmissionEpoch,
  didMachineAdmissionEpochChangeSince,
  getAdmissionAuthExpiry,
  getAdmissionDbEpoch,
  getAdmissionExpiry,
  getAuthDbEpoch,
  getAuthEpochSnapshot,
  hasMachineAdmissionInvalidationSince,
  invalidateMachineAdmissionCache,
  isAuthEpochSnapshotFresh,
  isMachineAdmissionSnapshotFresh,
  readDbAdmissionEpoch,
  scopeKeysForAdmissionCheck,
  type MachineAdmissionEpochSnapshot,
} from '../share/machine-admission-cache.js';
import { gateMachineAction } from '../security/machine-action-gate.js';
import { MACHINE_ACTION, MACHINE_ACTION_RATE_LIMIT, MACHINE_DENIAL_REASON } from '../../../shared/machine-access-policy.js';
import { resolveMachineTargetServerId, resolveMachineTargetServerIdFresh } from '../share/machine-access.js';

/** Extra time the relay waits beyond the node's own timeout before giving up (F: deadline ≥ node timeout). */
const DEFAULT_RELAY_DEADLINE_BUFFER_MS = 30_000;
let relayDeadlineBufferMs = DEFAULT_RELAY_DEADLINE_BUFFER_MS;

/** Test-only deadline seam; production retains the 30s post-node buffer. */
export function __setMachineExecRelayDeadlineBufferMsForTests(value?: number): void {
  if (value === undefined) {
    relayDeadlineBufferMs = DEFAULT_RELAY_DEADLINE_BUFFER_MS;
    return;
  }
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid_relay_deadline_buffer');
  relayDeadlineBufferMs = value;
}

/**
 * Dispatch a validated exec frame to the target. Returns `{online:false}` when the
 * target is not connected (→ `not_dispatched`), or `{online:true, result?}` where a
 * missing result means the relay deadline elapsed (→ `dispatched_no_result`).
 * Injectable so the authz/outcome logic is testable without a live daemon.
 */
export type ExecDispatcher = (
  targetServerId: string,
  frame: MachineExecFrame,
  deadlineMs: number,
  onChunk?: (chunk: RemoteExecOutputChunk) => void,
) => Promise<{ online: boolean; result?: RemoteExecResult }>;

export type ExecListDispatcher = (
  targetServerId: string,
  frame: MachineExecListFrame,
  deadlineMs: number,
) => Promise<{ online: boolean; result?: MachineExecListResultFrame }>;

export type ExecStopDispatcher = (
  targetServerId: string,
  frame: MachineExecStopFrame,
  deadlineMs: number,
) => Promise<{ online: boolean; result?: MachineExecStopResultFrame }>;

export interface ExecControlDispatchers {
  list?: ExecListDispatcher;
  stop?: ExecStopDispatcher;
}

const DEFAULT_EXEC_CONTROL_TIMEOUT_MS = 15_000;

/** Body fields a source may supply. Identity/target/correlation are server-owned and rejected if present. */
const ALLOWED_EXEC_BODY_KEYS = new Set(['command', 'shell', 'cwd', 'timeoutMs']);
const ALLOWED_EXEC_LIST_BODY_KEYS = new Set<string>([]);
const ALLOWED_EXEC_STOP_BODY_KEYS = new Set(['workload', 'all']);

/**
 * Durable exec-intent store (audit-checklist invariant): the dispatch intent is
 * persisted BEFORE the MACHINE_EXEC send, and the SAME `correlationId` record is
 * later updated with the truthful terminal outcome. This is a HARD, fail-closed
 * gate — NOT best-effort `logAudit`: if `record()` cannot durably persist, the
 * route STOPS before dispatch (503) and the command is never sent.
 *
 * Injectable so the invariant is enforced/tested without coupling this slice to a
 * schema. When no store is wired, the gate is dormant (see the export at the
 * bottom) — the durable table + production wiring are integrated separately.
 */
export interface ExecIntentStore {
  /** Persist a `pending` intent. MUST reject if it cannot durably persist (→ 503, no dispatch). */
  record(db: Database, intent: {
    correlationId: string;
    userId: string;
    sourceServerId: string;
    targetServerId: string;
    shell: string;
    commandSha256: string;
    commandLengthBytes: number;
    /** The share participant whose turn this was, and where the actor's access came from (owner / share / group). */
    delegatedActorUserId?: string;
    accessSource?: string | null;
    /** Scope keys checked atomically in the same INSERT ... RETURNING when supported by the DB. */
    admissionScopeKeys?: readonly string[];
    /** Source-auth scope keys checked atomically in the same INSERT ... RETURNING when supported by the DB. */
    authScopeKeys?: readonly string[];
  }): Promise<void | { admissionEpoch?: number | null; authEpoch?: number | null; auditHandle?: unknown }>;
  /** Update the SAME `correlationId` record with the truthful terminal outcome after dispatch. */
  settle(db: Database, correlationId: string, outcome: RemoteExecOutcome, result: {
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
  }, auditHandle?: unknown): Promise<void>;
}

/** Default dispatcher: live WsBridge push + per-pod pending-RPC (bound to connection generation). */
async function defaultDispatcher(
  db: Database,
  ...[targetServerId, frame, deadlineMs, onChunk]: Parameters<ExecDispatcher>
): ReturnType<ExecDispatcher> {
  const bridge = WsBridge.get(targetServerId);
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const generation = bridge.daemonConnectionGeneration();
  // Register the pending entry BEFORE sending: a fast result must not arrive
  // before the correlation exists (the registry would drop it). The send is
  // non-queueing + generation-bound — if it doesn't land on this exact live
  // generation the pending is cancelled and the outcome is `not_dispatched`
  // (the command definitely did not execute), never a queued late replay.
  const pending = registerPendingExec(targetServerId, frame.correlationId, generation, deadlineMs, onChunk);
  const sent = bridge.trySendMachineExec(
    JSON.stringify({ type: DAEMON_COMMAND_TYPES.MACHINE_EXEC, ...frame }),
    generation,
  );
  if (sent !== 'sent') {
    cancelPendingExec(frame.correlationId);
    if (sent === 'offline') daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const result = await pending;
  return { online: true, ...(result ? { result } : {}) };
}

async function dispatchControlFrame<TResult>(
  db: Database,
  targetServerId: string,
  correlationId: string,
  frameJson: string,
  deadlineMs: number,
  register: (serverId: string, corrId: string, gen: number, timeout: number) => Promise<TResult | null>,
  cancel: (corrId: string) => boolean,
): Promise<{ online: boolean; result?: TResult }> {
  const bridge = WsBridge.get(targetServerId);
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const generation = bridge.daemonConnectionGeneration();
  const pending = register(targetServerId, correlationId, generation, deadlineMs);
  const sent = bridge.trySendMachineExec(frameJson, generation);
  if (sent !== 'sent') {
    cancel(correlationId);
    if (sent === 'offline') daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const result = await pending;
  return { online: true, ...(result ? { result } : {}) };
}

async function defaultListDispatcher(
  db: Database,
  targetServerId: string,
  frame: MachineExecListFrame,
  deadlineMs: number,
): Promise<{ online: boolean; result?: MachineExecListResultFrame }> {
  return dispatchControlFrame(
    db,
    targetServerId,
    frame.correlationId,
    JSON.stringify({ type: DAEMON_COMMAND_TYPES.MACHINE_EXEC_LIST, ...frame }),
    deadlineMs,
    registerPendingExecList,
    cancelPendingExecList,
  );
}

async function defaultStopDispatcher(
  db: Database,
  targetServerId: string,
  frame: MachineExecStopFrame,
  deadlineMs: number,
): Promise<{ online: boolean; result?: MachineExecStopResultFrame }> {
  return dispatchControlFrame(
    db,
    targetServerId,
    frame.correlationId,
    JSON.stringify({ type: DAEMON_COMMAND_TYPES.MACHINE_EXEC_STOP, ...frame }),
    deadlineMs,
    registerPendingExecStop,
    cancelPendingExecStop,
  );
}

function outcomeFor(dispatch: { online: boolean; result?: RemoteExecResult }): RemoteExecOutcome {
  if (!dispatch.online) return 'not_dispatched';
  const r = dispatch.result;
  if (!r) return 'dispatched_no_result';
  if (r.timedOut) return 'node_timeout';
  if (!r.ok && r.exitCode == null) return 'spawn_error';
  return 'completed';
}

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
const MACHINE_ACTION_RATE_LIMIT_WINDOW_SECONDS = MACHINE_ACTION_RATE_LIMIT.WINDOW_MS / 1000;

function preDispatchEnvelope(reason: MachineExecHttpReason) {
  return encodeMachineExecHttpEnvelope('not_dispatched', undefined, reason);
}

/**
 * A dependency-free current-protocol fallback for the post-dispatch uncertainty
 * boundary. Once dispatch has been attempted, an exception cannot prove that the
 * command did not run, so callers must never receive a generic 500 or a retry-safe
 * `not_dispatched` response — even if the normal result encoder itself rejects an
 * anomalous dispatcher value.
 */
function postDispatchIndeterminateEnvelope(reason: 'relay_deadline' | 'invalid_result'): MachineExecHttpEnvelope {
  return {
    protocol: MACHINE_EXEC_HTTP_PROTOCOL,
    version: MACHINE_EXEC_HTTP_ENVELOPE_VERSION,
    outcome: 'dispatched_no_result',
    reason,
  };
}

function assertHttpEnvelopeWithinCap(envelope: unknown): void {
  if (utf8ByteLength(JSON.stringify(envelope)) > MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES) {
    throw new Error('machine_exec_http_response_too_large');
  }
}

function parseFiniteAccessExpiry(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

const MAX_AUTHORITATIVE_RECHECK_ATTEMPTS = 2;

async function settleRefusedIntent(
  db: Database,
  intentStore: ExecIntentStore | undefined,
  correlationId: string,
  targetId: string,
  logLabel: string,
  auditHandle?: unknown,
): Promise<void> {
  if (!intentStore) return;
  await intentStore.settle(db, correlationId, 'not_dispatched', {
    exitCode: null,
    timedOut: false,
    durationMs: 0,
  }, auditHandle).catch((err) => logger.error({ serverId: targetId, correlationId, err }, logLabel));
}

/**
 * Authoritatively re-verify the source daemon credential and evict its stale cache entry on failure.
 * Shared by `verifyAdmissionAfterIntent` and pre-intent 403 refusal branches so cached source auth
 * never masks a disabled account or rotated/revoked bearer token as a business 403.
 */
async function recheckSourceAuthFresh(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env' | 'header'>,
  sourceServerId: string,
  userId: string,
): Promise<{ ok: true } | { ok: false; status: 401 | 403; error: 'source_auth_invalidated' }> {
  const freshAuth = await resolveAuthOutcomeFresh(c);
  if (
    !freshAuth.auth
    || freshAuth.auth.credentialKind !== 'daemon'
    || freshAuth.auth.nodeRole !== NODE_ROLE.FULL
    || freshAuth.auth.serverId !== sourceServerId
    || freshAuth.auth.userId !== userId
  ) {
    invalidateMachineAdmissionCache(c.env.DB, {
      serverIds: [sourceServerId],
      userIds: [userId],
      reason: 'source_auth_invalidated',
    });
    return {
      ok: false,
      // Match uncached resolveAuth semantics: missing/revoked/rotated credential or disabled owner is 401;
      // valid auth with wrong credentialKind/nodeRole/serverId/userId is 403.
      status: !freshAuth.auth ? 401 : 403,
      error: 'source_auth_invalidated',
    };
  }
  return { ok: true };
}

async function verifyAdmissionAfterIntent(
  c: Pick<Context<{ Bindings: Env }>, 'env' | 'req' | 'header'>,
  params: {
    sourceServerId: string;
    userId: string;
    targetReference: string;
    authEpoch: MachineAdmissionEpochSnapshot | undefined;
    authDbEpoch: number | null | undefined;
    targetSnapshotBefore: MachineAdmissionEpochSnapshot;
    admissionSnapshotBefore: MachineAdmissionEpochSnapshot;
    admissionInput: {
      token: string | undefined;
      signingKey: string;
      authenticatedSourceServerId: string;
      sourceOwnerUserId: string;
      targetServerId: string;
      action: typeof MACHINE_ACTION.EXEC;
      now: number;
    };
    operational: {
      target: { user_id: string; access_expires_at: number | null };
      delegatedActorUserId?: string;
    };
    intentAdmissionEpoch: number | null | undefined;
    intentAuthEpoch: number | null | undefined;
    intentStore?: ExecIntentStore;
    intentAuditHandle?: unknown;
    correlationId: string;
    targetId: string;
    logLabel: string;
  },
): Promise<{ ok: true } | { ok: false; reason: MachineExecHttpReason; error: string; status?: 401 | 403 }> {
  const nowAfterIntent = Date.now();
  const targetAccessExpiry = parseFiniteAccessExpiry(params.operational.target.access_expires_at);
  const admissionExpiry = getAdmissionExpiry(params.operational);
  const admissionAuthExpiry = getAdmissionAuthExpiry(params.operational);
  const admissionDbEpoch = getAdmissionDbEpoch(params.operational);
  const targetOwnerUserId = params.operational.target.user_id === params.userId ? params.userId : undefined;
  const epochIds = {
    sourceServerId: params.sourceServerId,
    targetServerId: params.targetId,
    userId: params.userId,
    targetOwnerUserId,
    delegatedActorUserId: params.operational.delegatedActorUserId,
  };

  const authFresh = isAuthEpochSnapshotFresh(c.env.DB, params.authEpoch, {
    sourceServerId: params.sourceServerId,
    userId: params.userId,
  });
  // Verify target resolution against the CANONICAL `targetId` (not raw numeric `nodeId` reference)
  // using invalidation history since `targetSnapshotBefore` was captured.
  const targetFresh = !hasMachineAdmissionInvalidationSince(
    c.env.DB,
    params.targetSnapshotBefore.epoch,
    params.targetSnapshotBefore.globalEpoch,
    {
      serverIds: [params.sourceServerId, params.targetId],
      userIds: [params.userId],
      serverIdsKnown: true,
      userIdsKnown: true,
      teamIdsKnown: true,
    },
  );
  const admissionFresh = isMachineAdmissionSnapshotFresh(c.env.DB, params.admissionSnapshotBefore, epochIds);
  const tokenLive = !params.admissionInput.token || isTurnAuthorityGrantActive(params.admissionInput.token, nowAfterIntent);
  // Missing cache metadata (e.g. from a test spy or bypassed helper) must NEVER take the fast path.
  const expiryValid = admissionExpiry !== undefined
    && admissionExpiry > nowAfterIntent
    && (admissionAuthExpiry === undefined || admissionAuthExpiry > nowAfterIntent)
    && (targetAccessExpiry === undefined || targetAccessExpiry > nowAfterIntent);

  const epochMismatch = (
    cachedDbEpoch: number | null | undefined,
    intentEpoch: number | null | undefined,
  ): boolean => {
    // Missing table / transient DB read error (`undefined`): never trust cached entry.
    if (cachedDbEpoch === undefined) return true;
    // Unit/mock DB without `machine_admission_epochs`: allow only when intent store also returns no epoch.
    if (cachedDbEpoch === null) return intentEpoch !== null && intentEpoch !== undefined;
    // Real DB epoch cached: intent MUST return a finite number <= cachedDbEpoch.
    return intentEpoch === null || intentEpoch === undefined || intentEpoch > cachedDbEpoch;
  };
  const dbEpochFresh = !epochMismatch(admissionDbEpoch, params.intentAdmissionEpoch)
    && !epochMismatch(params.authDbEpoch, params.intentAuthEpoch);
  if (!dbEpochFresh) {
    invalidateMachineAdmissionCache(c.env.DB, {
      serverIds: [params.sourceServerId, params.targetId],
      userIds: [params.userId, params.operational.target.user_id],
      ...(params.operational.delegatedActorUserId ? { all: true } : {}),
      reason: 'db_epoch_mismatch',
    });
  }

  if (authFresh && targetFresh && admissionFresh && tokenLive && expiryValid && dbEpochFresh) {
    return { ok: true };
  }

  // Authoritative fallback: re-verify source daemon Bearer, target resolution, and admission/CLI policy bypassing ALL caches.
  const fallbackAdmKeys = scopeKeysForAdmissionCheck({
    sourceServerId: params.sourceServerId,
    targetServerId: params.targetId,
    userId: params.userId,
    delegatedActorUserId: params.operational.delegatedActorUserId,
  });
  const fallbackAuthKeys = [MACHINE_ADMISSION_DB_GLOBAL_SCOPE, `server:${params.sourceServerId}`];
  for (let attempt = 0; attempt < MAX_AUTHORITATIVE_RECHECK_ATTEMPTS; attempt += 1) {
    const attemptNow = Date.now();
    const attemptSnapshot = captureMachineAdmissionEpoch(c.env.DB, {
      sourceServerId: params.sourceServerId,
      targetServerId: params.targetId,
      userId: params.userId,
      targetOwnerUserId: params.operational.target.user_id,
    });
    const [attemptAdmDbBefore, attemptAuthDbBefore] = await Promise.all([
      readDbAdmissionEpoch(c.env.DB, fallbackAdmKeys),
      readDbAdmissionEpoch(c.env.DB, fallbackAuthKeys),
    ]);

    const srcCheck = await recheckSourceAuthFresh(c, params.sourceServerId, params.userId);
    if (!srcCheck.ok) {
      await settleRefusedIntent(c.env.DB, params.intentStore, params.correlationId, params.targetId, params.logLabel, params.intentAuditHandle);
      return {
        ok: false,
        reason: 'scoped_auth',
        error: srcCheck.error,
        status: srcCheck.status,
      };
    }

    const freshTargetId = await resolveMachineTargetServerIdFresh(c.env.DB, params.targetReference);
    if (!freshTargetId || freshTargetId !== params.targetId || freshTargetId === params.sourceServerId) {
      await settleRefusedIntent(c.env.DB, params.intentStore, params.correlationId, params.targetId, params.logLabel, params.intentAuditHandle);
      return { ok: false, reason: 'target_forbidden', error: 'target_changed_or_revoked' };
    }

    const recheck = await admitMachineActionFresh(c.env.DB, { ...params.admissionInput, now: attemptNow });
    if (!recheck.ok) {
      await settleRefusedIntent(c.env.DB, params.intentStore, params.correlationId, params.targetId, params.logLabel, params.intentAuditHandle);
      if (recheck.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      const recheckReason: MachineExecHttpReason = recheck.reason === MACHINE_DENIAL_REASON.EXEC_DISABLED
        ? 'exec_disabled'
        : recheck.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED
          ? 'scoped_auth'
          : 'target_forbidden';
      return { ok: false, reason: recheckReason, error: recheck.reason };
    }

    // Verify both local invalidation epochs AND authoritative DB epochs remained unchanged during the slow recheck
    // (catches concurrent cross-Pod revocations even when PG NOTIFY is dropped!).
    const [attemptAdmDbAfter, attemptAuthDbAfter] = await Promise.all([
      readDbAdmissionEpoch(c.env.DB, fallbackAdmKeys),
      readDbAdmissionEpoch(c.env.DB, fallbackAuthKeys),
    ]);
    const dbEpochChangedDuringRecheck = attemptAdmDbBefore === undefined
      || attemptAdmDbAfter === undefined
      || attemptAuthDbBefore === undefined
      || attemptAuthDbAfter === undefined
      || attemptAdmDbBefore !== attemptAdmDbAfter
      || attemptAuthDbBefore !== attemptAuthDbAfter;
    const changedDuringRecheck = dbEpochChangedDuringRecheck
      || didMachineAdmissionEpochChangeSince(c.env.DB, attemptSnapshot, {
        sourceServerId: params.sourceServerId,
        targetServerId: params.targetId,
        userId: params.userId,
        targetOwnerUserId: recheck.target.user_id,
        delegatedActorUserId: recheck.delegatedActorUserId,
      });
    if (changedDuringRecheck) {
      continue;
    }

    // Re-check ONLY real authorization expiry (shares/grants) and grant liveness AFTER the final await,
    // immediately before `return { ok: true }` with ZERO async gap left.
    // Never reject a permanent owner/group grant merely because the 5s cache TTL elapsed during a slow DB query.
    const postRecheckNow = Date.now();
    const recheckTargetExp = parseFiniteAccessExpiry(recheck.target.access_expires_at);
    const recheckAuthExp = getAdmissionAuthExpiry(recheck);
    const recheckTokenLive = !params.admissionInput.token || isTurnAuthorityGrantActive(params.admissionInput.token, postRecheckNow);
    if (
      !recheckTokenLive
      || (recheckTargetExp !== undefined && recheckTargetExp <= postRecheckNow)
      || (recheckAuthExp !== undefined && recheckAuthExp <= postRecheckNow)
    ) {
      await settleRefusedIntent(c.env.DB, params.intentStore, params.correlationId, params.targetId, params.logLabel, params.intentAuditHandle);
      if (!recheckTokenLive) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
        return { ok: false, reason: 'scoped_auth', error: 'turn_authority_expired' };
      }
      return { ok: false, reason: 'target_forbidden', error: 'access_expired_during_recheck' };
    }
    return { ok: true };
  }

  await settleRefusedIntent(c.env.DB, params.intentStore, params.correlationId, params.targetId, params.logLabel, params.intentAuditHandle);
  return { ok: false, reason: 'target_forbidden', error: 'admission_changed_during_recheck' };
}

/**
 * `POST /api/machine/exec?serverId=<target>` — the source (a FULL daemon) runs a
 * one-shot command on an owned or Participant-shared CONTROLLED target. `?serverId=` is the target /
 * pod-routing key; `X-Server-Id`+Bearer (resolved route-locally) is the source.
 */
export function createMachineExecRoutes(
  dispatcher?: ExecDispatcher,
  intentStore?: ExecIntentStore,
  controlDispatchers?: ExecControlDispatchers,
) {
  const routes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

  routes.post('/', async (c) => {
    let auth: Awaited<ReturnType<typeof resolveAuthCached>>;
    try {
      auth = await resolveAuthCached(c);
    } catch (err) {
      if (err instanceof MachineAdmissionCacheOverloadedError || err instanceof MachineAdmissionCacheStaleError) {
        return c.json(preDispatchEnvelope('target_unavailable'), 503);
      }
      throw err;
    }
    if (!auth) return c.json(preDispatchEnvelope('scoped_auth'), 401);
    const userId = auth.userId;
    const sourceServerId = auth.serverId;
    if (auth.nodeRole !== NODE_ROLE.FULL || !sourceServerId) return c.json(preDispatchEnvelope('scoped_auth'), 403);
    const authEpoch = getAuthEpochSnapshot(auth);
    const authDbEpoch = getAuthDbEpoch(auth);

    const targetReference = c.req.query('serverId');
    if (!targetReference) return c.json(preDispatchEnvelope('invalid_request'), 400);
    const targetSnapshotBefore = captureMachineAdmissionEpoch(c.env.DB, {
      sourceServerId,
      targetServerId: targetReference,
      userId,
    });
    let targetId: string | null;
    try {
      targetId = await resolveMachineTargetServerId(c.env.DB, targetReference);
    } catch (err) {
      if (err instanceof MachineAdmissionCacheOverloadedError || err instanceof MachineAdmissionCacheStaleError) {
        return c.json(preDispatchEnvelope('target_unavailable'), 503);
      }
      throw err;
    }
    if (!targetId) {
      const srcCheck = await recheckSourceAuthFresh(c, sourceServerId, userId);
      if (!srcCheck.ok) return c.json(preDispatchEnvelope('scoped_auth'), srcCheck.status);
      return c.json(preDispatchEnvelope('target_forbidden'), 403);
    }
    if (targetId === sourceServerId) {
      const srcCheck = await recheckSourceAuthFresh(c, sourceServerId, userId);
      if (!srcCheck.ok) return c.json(preDispatchEnvelope('scoped_auth'), srcCheck.status);
      return c.json(preDispatchEnvelope('scoped_auth'), 403);
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    // Strict HTTP identity/target validation: the target is the `?serverId=` query
    // key and the source is `X-Server-Id`+Bearer. The body carries ONLY exec
    // parameters — any identity/target/correlation field (or unknown field) in the
    // body is a mismatch/injection attempt and is rejected, never silently ignored.
    if (body) {
      for (const k of Object.keys(body)) {
        if (!ALLOWED_EXEC_BODY_KEYS.has(k)) {
          return c.json(preDispatchEnvelope('invalid_request'), 400);
        }
      }
    }
    const correlationId = randomBytes(16).toString('hex');
    // Reserved wire compatibility only: the relay owns this nonce and binds it
    // to the unpredictable correlation id. It is not a caller-controlled
    // deduplication key and carries no retry/exactly-once guarantee.
    const idempotencyKey = correlationId;
    const v = validateMachineExecFrame({
      type: DAEMON_COMMAND_TYPES.MACHINE_EXEC,
      ...(body ?? {}),
      correlationId,
      idempotencyKey,
    });
    if (!v.ok) return c.json(preDispatchEnvelope('invalid_request'), 400);

    const now = Date.now();
    // Hash and length only: the command text is never stored or logged.
    const commandSha256 = sha256Hex(v.value.command);
    // Byte length matches the validator's UTF-8 byte cap (a JS string `.length`
    // would under-count multibyte commands and break audit-vs-limit comparisons).
    const commandLengthBytes = utf8ByteLength(v.value.command);
    const admissionInput = {
      token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
      signingKey: c.env.JWT_SIGNING_KEY,
      authenticatedSourceServerId: sourceServerId,
      sourceOwnerUserId: userId,
      targetServerId: targetId,
      action: MACHINE_ACTION.EXEC,
      now,
    };
    const admissionSnapshotBefore = captureMachineAdmissionEpoch(c.env.DB, {
      sourceServerId,
      targetServerId: targetId,
      userId,
      targetOwnerUserId: userId,
    });
    // Operating a device is not executing on it: the owner, or an explicit execute grant, on a turn the owner's own request started
    // (shared/machine-access-policy.ts). Refused attempts are audited and rate limited here, the same as allowed ones.
    let gate: Awaited<ReturnType<typeof gateMachineAction>>;
    try {
      gate = await gateMachineAction(c.env.DB, {
        ...admissionInput,
        payload: { commandSha256, commandLength: commandLengthBytes },
        useAdmissionCache: true,
      });
    } catch (err) {
      if (err instanceof MachineAdmissionCacheOverloadedError || err instanceof MachineAdmissionCacheStaleError) {
        return c.json(preDispatchEnvelope('target_unavailable'), 503);
      }
      throw err;
    }
    if (!gate.ok) {
      if (gate.status === 429) {
        c.header('Retry-After', String(Math.ceil(MACHINE_ACTION_RATE_LIMIT_WINDOW_SECONDS)));
        return c.json(preDispatchEnvelope(gate.wireReason), 429);
      }
      const srcCheck = await recheckSourceAuthFresh(c, sourceServerId, userId);
      if (!srcCheck.ok) return c.json(preDispatchEnvelope('scoped_auth'), srcCheck.status);
      if (gate.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      return c.json(preDispatchEnvelope(gate.wireReason), gate.status);
    }
    const operational = gate.admission;
    const admissionScopeKeys = scopeKeysForAdmissionCheck({
      sourceServerId,
      targetServerId: targetId,
      userId,
      delegatedActorUserId: operational.delegatedActorUserId,
    });
    const authScopeKeys = [MACHINE_ADMISSION_DB_GLOBAL_SCOPE, `server:${sourceServerId}`];

    // Audit-checklist invariant: persist the dispatch intent BEFORE the send. This
    // is fail-closed — if the durable record cannot be written we refuse to run a
    // SYSTEM/root command at all (a crash after this leaves a `pending` row that is
    // itself truthful evidence of an indeterminate exec).
    let intentAdmissionEpoch: number | null | undefined;
    let intentAuthEpoch: number | null | undefined;
    let intentAuditHandle: unknown;
    if (intentStore) {
      try {
        const recorded = await intentStore.record(c.env.DB, {
          correlationId, userId, sourceServerId, targetServerId: targetId,
          shell: v.value.shell ?? 'default', commandSha256, commandLengthBytes,
          ...(operational.delegatedActorUserId ? { delegatedActorUserId: operational.delegatedActorUserId } : {}),
          accessSource: operational.target.access_source,
          admissionScopeKeys,
          authScopeKeys,
        });
        intentAdmissionEpoch = recorded?.admissionEpoch;
        intentAuthEpoch = recorded?.authEpoch;
        intentAuditHandle = recorded?.auditHandle;
      } catch (err) {
        logger.error({ serverId: targetId, err }, 'Refusing exec — durable intent could not be persisted');
        return c.json(preDispatchEnvelope('intent_unavailable'), 503);
      }
    }

    // Kill switch: skip duplicate DB recheck only when auth, target, admission epochs, DB epoch, expiry, and turn grant all remain valid.
    let recheckOutcome: Awaited<ReturnType<typeof verifyAdmissionAfterIntent>>;
    try {
      recheckOutcome = await verifyAdmissionAfterIntent(c, {
        sourceServerId,
        userId,
        targetReference,
        authEpoch,
        authDbEpoch,
        targetSnapshotBefore,
        admissionSnapshotBefore,
        admissionInput,
        operational,
        intentAdmissionEpoch,
        intentAuthEpoch,
        intentStore,
        intentAuditHandle,
        correlationId,
        targetId,
        logLabel: 'Failed to settle a refused exec intent',
      });
    } catch (err) {
      await settleRefusedIntent(c.env.DB, intentStore, correlationId, targetId, 'Failed to settle an errored exec intent', intentAuditHandle);
      if (err instanceof MachineAdmissionCacheOverloadedError) {
        return c.json(preDispatchEnvelope('target_unavailable'), 503);
      }
      throw err;
    }
    if (!recheckOutcome.ok) {
      return c.json(preDispatchEnvelope(recheckOutcome.reason), recheckOutcome.status ?? 403);
    }

    const nodeTimeout = Math.min(v.value.timeoutMs ?? REMOTE_EXEC_DEFAULT_TIMEOUT_MS, REMOTE_EXEC_MAX_TIMEOUT_MS);
    const executeDispatched = async (onChunk?: (chunk: RemoteExecOutputChunk) => void): Promise<MachineExecHttpEnvelope> => {
      let outcome: RemoteExecOutcome = 'dispatched_no_result';
      let result: RemoteExecResult | undefined;
      let envelope: MachineExecHttpEnvelope = postDispatchIndeterminateEnvelope('invalid_result');
      try {
        const dispatchToTarget = dispatcher ?? defaultDispatcher.bind(null, c.env.DB);
        let dispatch = await dispatchToTarget(targetId, v.value, nodeTimeout + relayDeadlineBufferMs, onChunk);
        let invalidResult = false;
        if (dispatch.result) {
          const normalized = validateMachineExecResultFrame({
            type: DAEMON_MSG.MACHINE_EXEC_RESULT,
            correlationId: v.value.correlationId,
            ok: dispatch.result.ok,
            exitCode: dispatch.result.exitCode,
            stdout: dispatch.result.stdout,
            stderr: dispatch.result.stderr,
            truncated: dispatch.result.truncated,
            timedOut: dispatch.result.timedOut,
            durationMs: dispatch.result.durationMs,
            error: dispatch.result.error,
          });
          if (!normalized.ok) {
            invalidResult = true;
            dispatch = { online: dispatch.online };
          }
        }
        outcome = invalidResult ? 'dispatched_no_result' : outcomeFor(dispatch);
        result = dispatch.result;
        envelope = encodeMachineExecHttpEnvelope(outcome, result, invalidResult ? 'invalid_result' : undefined);
        assertHttpEnvelopeWithinCap(envelope);
      } catch (err) {
        // The dispatcher may have sent before throwing, and an invalid/oversized
        // result may fail during normalization or encoding. All such paths are
        // conservatively indeterminate and remain on the current versioned wire.
        logger.error({ serverId: targetId, correlationId, err }, 'Exec post-dispatch processing failed; returning indeterminate outcome');
        outcome = 'dispatched_no_result';
        result = undefined;
        envelope = postDispatchIndeterminateEnvelope('invalid_result');
      }

      // Update the SAME correlationId record with the truthful terminal outcome.
      // A settle failure after dispatch cannot un-run the command and MUST NOT turn a
      // completed exec into a 5xx (that would induce a retry of a non-idempotent
      // command); the `pending` row remains as indeterminate evidence.
      if (intentStore) {
        await intentStore.settle(c.env.DB, correlationId, outcome, {
          exitCode: result?.exitCode ?? null,
          timedOut: result?.timedOut ?? false,
          durationMs: result?.durationMs ?? 0,
        }, intentAuditHandle).catch((err) => logger.error({ serverId: targetId, correlationId, err }, 'Failed to settle exec intent'));
      }
      // NOTE: no separate `logAudit('machine.exec')` here — the durable
      // `machine_exec_audit` row (record → settle) is the single semantic record.
      return envelope;
    };

    const wantsStream = c.req.header('accept')?.toLowerCase().includes(MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE) === true;
    if (!wantsStream) return c.json(await executeDispatched());

    const encoder = new TextEncoder();
    let consumerClosed = false;
    const bodyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const writeLine = (frame: unknown) => {
          if (consumerClosed) return;
          try { controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`)); } catch { consumerClosed = true; }
        };
        void executeDispatched((chunk) => writeLine(encodeMachineExecHttpStreamChunk(chunk)))
          .then((envelope) => writeLine(encodeMachineExecHttpStreamResult(envelope)))
          .catch((err) => {
            logger.error({ serverId: targetId, correlationId, err }, 'Exec stream finalization failed');
            writeLine(encodeMachineExecHttpStreamResult(postDispatchIndeterminateEnvelope('invalid_result')));
          })
          .finally(() => {
            if (consumerClosed) return;
            try { controller.close(); } catch { /* already closed */ }
          });
      },
      cancel() { consumerClosed = true; },
    });
    return new Response(bodyStream, {
      status: 200,
      headers: {
        'content-type': `${MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE}; charset=utf-8`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  type ExecControlContext = Context<{ Bindings: Env; Variables: { userId: string; role: string } }>;

  async function admitControlRequest(
    c: ExecControlContext,
    correlationId: string,
    payloadText: string,
    shellLabel: string,
  ): Promise<
    | { ok: true; targetId: string; auditHandle?: unknown }
    | { ok: false; response: Response }
  > {
    let auth: Awaited<ReturnType<typeof resolveAuthCached>>;
    try {
      auth = await resolveAuthCached(c);
    } catch (err) {
      if (err instanceof MachineAdmissionCacheOverloadedError || err instanceof MachineAdmissionCacheStaleError) {
        return { ok: false, response: c.json({ ok: false, reason: 'target_unavailable', error: 'busy' }, 503) };
      }
      throw err;
    }
    if (!auth) return { ok: false, response: c.json({ ok: false, reason: 'scoped_auth', error: 'unauthorized' }, 401) };
    const userId = auth.userId;
    const sourceServerId = auth.serverId;
    if (auth.nodeRole !== NODE_ROLE.FULL || !sourceServerId) {
      return { ok: false, response: c.json({ ok: false, reason: 'scoped_auth', error: 'forbidden' }, 403) };
    }
    const authEpoch = getAuthEpochSnapshot(auth);
    const authDbEpoch = getAuthDbEpoch(auth);
    const targetReference = c.req.query('serverId');
    if (!targetReference) {
      return { ok: false, response: c.json({ ok: false, reason: 'invalid_request', error: 'missing serverId' }, 400) };
    }
    const targetSnapshotBefore = captureMachineAdmissionEpoch(c.env.DB, {
      sourceServerId,
      targetServerId: targetReference,
      userId,
    });
    let targetId: string | null;
    try {
      targetId = await resolveMachineTargetServerId(c.env.DB, targetReference);
    } catch (err) {
      if (err instanceof MachineAdmissionCacheOverloadedError || err instanceof MachineAdmissionCacheStaleError) {
        return { ok: false, response: c.json({ ok: false, reason: 'target_unavailable', error: 'busy' }, 503) };
      }
      throw err;
    }
    if (!targetId) {
      const srcCheck = await recheckSourceAuthFresh(c, sourceServerId, userId);
      if (!srcCheck.ok) {
        return { ok: false, response: c.json({ ok: false, reason: 'scoped_auth', error: srcCheck.error }, srcCheck.status) };
      }
      return { ok: false, response: c.json({ ok: false, reason: 'target_forbidden', error: 'target forbidden' }, 403) };
    }
    if (targetId === sourceServerId) {
      const srcCheck = await recheckSourceAuthFresh(c, sourceServerId, userId);
      if (!srcCheck.ok) {
        return { ok: false, response: c.json({ ok: false, reason: 'scoped_auth', error: srcCheck.error }, srcCheck.status) };
      }
      return { ok: false, response: c.json({ ok: false, reason: 'scoped_auth', error: 'cannot target self' }, 403) };
    }

    const now = Date.now();
    const commandSha256 = sha256Hex(payloadText);
    const commandLengthBytes = utf8ByteLength(payloadText);
    const admissionInput = {
      token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
      signingKey: c.env.JWT_SIGNING_KEY,
      authenticatedSourceServerId: sourceServerId,
      sourceOwnerUserId: userId,
      targetServerId: targetId,
      action: MACHINE_ACTION.EXEC,
      now,
    };
    const admissionSnapshotBefore = captureMachineAdmissionEpoch(c.env.DB, {
      sourceServerId,
      targetServerId: targetId,
      userId,
      targetOwnerUserId: userId,
    });
    let gate: Awaited<ReturnType<typeof gateMachineAction>>;
    try {
      gate = await gateMachineAction(c.env.DB, {
        ...admissionInput,
        payload: { commandSha256, commandLength: commandLengthBytes },
        useAdmissionCache: true,
      });
    } catch (err) {
      if (err instanceof MachineAdmissionCacheOverloadedError || err instanceof MachineAdmissionCacheStaleError) {
        return { ok: false, response: c.json({ ok: false, reason: 'target_unavailable', error: 'busy' }, 503) };
      }
      throw err;
    }
    if (!gate.ok) {
      if (gate.status === 429) {
        c.header('Retry-After', String(Math.ceil(MACHINE_ACTION_RATE_LIMIT_WINDOW_SECONDS)));
        return { ok: false, response: c.json({ ok: false, reason: gate.wireReason, error: gate.reason }, 429) };
      }
      const srcCheck = await recheckSourceAuthFresh(c, sourceServerId, userId);
      if (!srcCheck.ok) {
        return { ok: false, response: c.json({ ok: false, reason: 'scoped_auth', error: srcCheck.error }, srcCheck.status) };
      }
      if (gate.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      return { ok: false, response: c.json({ ok: false, reason: gate.wireReason, error: gate.reason }, gate.status) };
    }
    const operational = gate.admission;
    const admissionScopeKeys = scopeKeysForAdmissionCheck({
      sourceServerId,
      targetServerId: targetId,
      userId,
      delegatedActorUserId: operational.delegatedActorUserId,
    });
    const authScopeKeys = [MACHINE_ADMISSION_DB_GLOBAL_SCOPE, `server:${sourceServerId}`];

    let intentAdmissionEpoch: number | null | undefined;
    let intentAuthEpoch: number | null | undefined;
    let intentAuditHandle: unknown;
    if (intentStore) {
      try {
        const recorded = await intentStore.record(c.env.DB, {
          correlationId,
          userId,
          sourceServerId,
          targetServerId: targetId,
          shell: shellLabel,
          commandSha256,
          commandLengthBytes,
          ...(operational.delegatedActorUserId ? { delegatedActorUserId: operational.delegatedActorUserId } : {}),
          accessSource: operational.target.access_source,
          admissionScopeKeys,
          authScopeKeys,
        });
        intentAdmissionEpoch = recorded?.admissionEpoch;
        intentAuthEpoch = recorded?.authEpoch;
        intentAuditHandle = recorded?.auditHandle;
      } catch (err) {
        logger.error({ serverId: targetId, err }, 'Refusing exec control — durable intent could not be persisted');
        return { ok: false, response: c.json({ ok: false, reason: 'intent_unavailable', error: 'intent_unavailable' }, 503) };
      }
    }

    let recheckOutcome: Awaited<ReturnType<typeof verifyAdmissionAfterIntent>>;
    try {
      recheckOutcome = await verifyAdmissionAfterIntent(c, {
        sourceServerId,
        userId,
        targetReference,
        authEpoch,
        authDbEpoch,
        targetSnapshotBefore,
        admissionSnapshotBefore,
        admissionInput,
        operational,
        intentAdmissionEpoch,
        intentAuthEpoch,
        intentStore,
        intentAuditHandle,
        correlationId,
        targetId,
        logLabel: 'Failed to settle refused exec control intent',
      });
    } catch (err) {
      await settleRefusedIntent(c.env.DB, intentStore, correlationId, targetId, 'Failed to settle errored exec control intent', intentAuditHandle);
      if (err instanceof MachineAdmissionCacheOverloadedError) {
        return { ok: false, response: c.json({ ok: false, reason: 'target_unavailable', error: 'busy' }, 503) };
      }
      throw err;
    }
    if (!recheckOutcome.ok) {
      return { ok: false, response: c.json({ ok: false, reason: recheckOutcome.reason, error: recheckOutcome.error }, recheckOutcome.status ?? 403) };
    }

    return intentAuditHandle !== undefined
      ? { ok: true, targetId, auditHandle: intentAuditHandle }
      : { ok: true, targetId };
  }

  async function settleControlIntent(
    db: Database,
    targetId: string,
    correlationId: string,
    outcome: RemoteExecOutcome,
    durationMs: number,
    auditHandle?: unknown,
  ): Promise<void> {
    if (!intentStore) return;
    const result = {
      exitCode: outcome === 'completed' ? 0 : null,
      timedOut: false,
      durationMs,
    };
    const settlePromise = auditHandle !== undefined
      ? intentStore.settle(db, correlationId, outcome, result, auditHandle)
      : intentStore.settle(db, correlationId, outcome, result);
    await settlePromise.catch((err) => logger.error({ serverId: targetId, correlationId, err }, 'Failed to settle exec control intent'));
  }

  routes.post('/list', async (c) => {
    const rawBody = await c.req.text();
    let body: Record<string, unknown> | null = null;
    if (rawBody.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json({ ok: false, reason: 'invalid_request', error: 'invalid body' }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, reason: 'invalid_request', error: 'invalid json' }, 400);
      }
      for (const k of Object.keys(body)) {
        if (!ALLOWED_EXEC_LIST_BODY_KEYS.has(k)) {
          return c.json({ ok: false, reason: 'invalid_request', error: `unknown_field:${k}` }, 400);
        }
      }
    }

    const correlationId = randomBytes(16).toString('hex');
    const v = validateMachineExecListFrame({ type: DAEMON_COMMAND_TYPES.MACHINE_EXEC_LIST, correlationId });
    if (!v.ok) return c.json({ ok: false, reason: 'invalid_request', error: v.error }, 400);

    const admitted = await admitControlRequest(c, correlationId, 'exec_list', 'control_list');
    if (!admitted.ok) return admitted.response;

    const startedAt = Date.now();
    const listToTarget = controlDispatchers?.list ?? defaultListDispatcher.bind(null, c.env.DB);
    let dispatch: { online: boolean; result?: MachineExecListResultFrame };
    try {
      dispatch = await listToTarget(admitted.targetId, v.value, DEFAULT_EXEC_CONTROL_TIMEOUT_MS);
    } catch {
      dispatch = { online: true };
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (!dispatch.online) {
      await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'not_dispatched', durationMs, admitted.auditHandle);
      return c.json({ ok: false, reason: 'target_unavailable', error: 'target machine is offline' }, 503);
    }
    if (!dispatch.result) {
      await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'dispatched_no_result', durationMs, admitted.auditHandle);
      return c.json({ ok: false, reason: 'relay_deadline', error: 'timed out waiting for target machine response' }, 504);
    }
    const normalized = validateMachineExecListResultFrame({
      type: DAEMON_MSG.MACHINE_EXEC_LIST_RESULT,
      correlationId,
      ok: dispatch.result.ok,
      workloads: dispatch.result.workloads,
      ...(dispatch.result.liveScopeCount !== undefined ? { liveScopeCount: dispatch.result.liveScopeCount } : {}),
      ...(dispatch.result.maxLiveScopes !== undefined ? { maxLiveScopes: dispatch.result.maxLiveScopes } : {}),
      ...(dispatch.result.sliceMemoryBytes !== undefined ? { sliceMemoryBytes: dispatch.result.sliceMemoryBytes } : {}),
      ...(dispatch.result.hostTotalRamBytes !== undefined ? { hostTotalRamBytes: dispatch.result.hostTotalRamBytes } : {}),
      ...(dispatch.result.hostAvailableRamBytes !== undefined ? { hostAvailableRamBytes: dispatch.result.hostAvailableRamBytes } : {}),
      ...(dispatch.result.error !== undefined ? { error: dispatch.result.error } : {}),
    });
    if (!normalized.ok) {
      await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'dispatched_no_result', durationMs, admitted.auditHandle);
      return c.json({ ok: false, reason: 'invalid_result', error: normalized.error }, 502);
    }
    if (!normalized.value.ok) {
      await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'spawn_error', durationMs, admitted.auditHandle);
      return c.json({ ok: false, reason: 'spawn_error', error: normalized.value.error ?? 'list_failed' }, 502);
    }
    await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'completed', durationMs, admitted.auditHandle);
    const { correlationId: _cid, ...payload } = normalized.value;
    return c.json(payload);
  });

  routes.post('/stop', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ ok: false, reason: 'invalid_request', error: 'invalid body' }, 400);
    }
    for (const k of Object.keys(body)) {
      if (!ALLOWED_EXEC_STOP_BODY_KEYS.has(k)) {
        return c.json({ ok: false, reason: 'invalid_request', error: `unknown_field:${k}` }, 400);
      }
    }
    const correlationId = randomBytes(16).toString('hex');
    const v = validateMachineExecStopFrame({
      type: DAEMON_COMMAND_TYPES.MACHINE_EXEC_STOP,
      correlationId,
      ...body,
    });
    if (!v.ok) return c.json({ ok: false, reason: 'invalid_request', error: v.error }, 400);

    const payloadDesc = v.value.all ? 'exec_stop:all' : `exec_stop:${v.value.workload ?? ''}`;
    const admitted = await admitControlRequest(c, correlationId, payloadDesc, 'control_stop');
    if (!admitted.ok) return admitted.response;

    const startedAt = Date.now();
    const stopToTarget = controlDispatchers?.stop ?? defaultStopDispatcher.bind(null, c.env.DB);
    let dispatch: { online: boolean; result?: MachineExecStopResultFrame };
    try {
      dispatch = await stopToTarget(admitted.targetId, v.value, DEFAULT_EXEC_CONTROL_TIMEOUT_MS);
    } catch {
      dispatch = { online: true };
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (!dispatch.online) {
      await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'not_dispatched', durationMs, admitted.auditHandle);
      return c.json({ ok: false, reason: 'target_unavailable', error: 'target machine is offline' }, 503);
    }
    if (!dispatch.result) {
      await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'dispatched_no_result', durationMs, admitted.auditHandle);
      return c.json({ ok: false, reason: 'relay_deadline', error: 'timed out waiting for target machine response' }, 504);
    }
    const normalized = validateMachineExecStopResultFrame({
      type: DAEMON_MSG.MACHINE_EXEC_STOP_RESULT,
      correlationId,
      ok: dispatch.result.ok,
      stopped: dispatch.result.stopped,
      notFound: dispatch.result.notFound,
      ...(dispatch.result.error !== undefined ? { error: dispatch.result.error } : {}),
    });
    if (!normalized.ok) {
      await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'dispatched_no_result', durationMs, admitted.auditHandle);
      return c.json({ ok: false, reason: 'invalid_result', error: normalized.error }, 502);
    }
    if (!normalized.value.ok) {
      await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'spawn_error', durationMs, admitted.auditHandle);
      const isBadTarget = normalized.value.error === 'invalid_workload_target' || normalized.value.error === 'missing_workload';
      return c.json(
        { ok: false, reason: isBadTarget ? 'invalid_request' : 'spawn_error', error: normalized.value.error ?? 'stop_failed' },
        isBadTarget ? 400 : 502,
      );
    }
    await settleControlIntent(c.env.DB, admitted.targetId, correlationId, 'completed', durationMs, admitted.auditHandle);
    const { correlationId: _cid, ...payload } = normalized.value;
    return c.json(payload);
  });

  return routes;
}

/**
 * Production intent store — stages pending intent in memory (zero synchronous PG writes)
 * and reads the live DB admission/auth epochs read-only to preserve cross-Pod revocation checks.
 * `settle` merges the terminal outcome into one complete row queued for async batched INSERT.
 */
export const machineExecAuditIntentStore: ExecIntentStore = {
  record: async (db, intent) => {
    const auditHandle = stageMachineExecAuditIntent(db, {
      correlationId: intent.correlationId,
      userId: intent.userId,
      sourceServerId: intent.sourceServerId,
      targetServerId: intent.targetServerId,
      commandSha256: intent.commandSha256,
      commandLength: intent.commandLengthBytes,
      shell: intent.shell,
      now: Date.now(),
      action: MACHINE_ACTION.EXEC,
      ...(intent.delegatedActorUserId ? { delegatedActorUserId: intent.delegatedActorUserId } : {}),
      accessSource: intent.accessSource ?? null,
    });
    const admissionScopeKeys = intent.admissionScopeKeys ?? scopeKeysForAdmissionCheck({
      sourceServerId: intent.sourceServerId,
      targetServerId: intent.targetServerId,
      userId: intent.userId,
      delegatedActorUserId: intent.delegatedActorUserId,
    });
    if (admissionScopeKeys.length === 0) {
      return { admissionEpoch: null, authEpoch: null, auditHandle };
    }
    const authScopeKeys = intent.authScopeKeys ?? [MACHINE_ADMISSION_DB_GLOBAL_SCOPE, `server:${intent.sourceServerId}`];
    const [admissionEpoch, authEpoch] = await Promise.all([
      readDbAdmissionEpoch(db, admissionScopeKeys),
      readDbAdmissionEpoch(db, authScopeKeys),
    ]);
    return {
      admissionEpoch: admissionEpoch === undefined ? undefined : admissionEpoch,
      authEpoch: authEpoch === undefined ? undefined : authEpoch,
      auditHandle,
    };
  },
  settle: async (db, correlationId, outcome, result, auditHandle) => {
    const updated = settleMachineExecAuditIntent(db, correlationId, {
      outcome,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      now: Date.now(),
    }, auditHandle as MachineExecAuditHandle | undefined);
    if (!updated) throw new Error('machine_exec_audit_result_not_updated');
  },
};

export const machineExecRoutes = createMachineExecRoutes(undefined, machineExecAuditIntentStore);
