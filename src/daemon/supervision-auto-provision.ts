import { TASK_PAIR_SESSION_ID_PREFIX } from '../../shared/task-pair.js';
import { createHash } from 'node:crypto';
import { AGY_SDK_PROVIDER_ID, isUnrecoverableAgySession } from '../../shared/agy-agent.js';
import { identityContentHash } from '../util/identity-prompt-hash.js';
import {
  DELEGATION_AVAILABILITY,
  resolveDelegationTargets,
} from '../../shared/delegation-availability.js';
import { isTransportSessionAgentType } from '../../shared/agent-types.js';
import { resolveEffectiveSessionModel } from '../../shared/session-model.js';
import {
  DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS,
  normalizeSupervisionExecutionPools,
  normalizeSupervisionExecutionConfig,
  supervisionExecutionModelMatches,
  type SupervisionAuditDegradedReason,
  type SupervisionExecutionConfig,
  type SupervisionProvisionFailureReason,
  type SupervisionProvisionPool,
  type SupervisionProvisioningEvidence,
} from '../../shared/supervision-execution-pool.js';
import { resolvePeerAuditProviderFamily as resolveSharedPeerAuditProviderFamily } from '../../shared/peer-audit.js';
import {
  SUPERVISION_TASK_HOUSEKEEPING_MAX_BATCH_SIZE,
  SUPERVISION_TRANSPORT_CONFIG_KEY,
  extractSessionSupervisionSnapshot,
  isAutomaticSupervisionEnabled,
  isTerminalSupervisionTaskStatus,
} from '../../shared/supervision-config.js';
import type { SessionRecord } from '../store/session-store.js';
import { getSession, listSessions } from '../store/session-store.js';
import { resolvePeerAuditProviderFamily } from './peer-audit-candidates.js';
import { isSubSessionPinned } from '../../shared/subsession-pin.js';
import { delegationTargetInputs } from './delegation-admission.js';
import { startSubSession, stopSubSession, type SubSessionRecord } from './subsession-manager.js';
import { getActiveServerLink } from './active-server-link.js';
import { announceSubSession, type SubSessionAnnounceOutcome } from './subsession-sync.js';
import { isNonDaemonProcess } from './process-role.js';
import { getTransportRuntime } from '../agent/session-manager.js';
import { closeSubSession } from './session-close.js';
import { overlayCachedExecutionPools } from './supervisor-defaults-cache.js';
import logger from '../util/logger.js';
import type { SupervisionTaskRegistry } from './supervision-state-store.js';
import {
  SEND_AUTO_SESSION_ID_PREFIX,
  SEND_AUTO_PROVISION_CREATED_SESSION_SOURCE,
  TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT,
  TASK_PAIR_CREATED_SESSION_REASONS,
  TASK_PAIR_CREATED_SESSION_SOURCE,
  type TaskPairCreatedSessionMetadata,
  type TaskPairCreatedSessionReason,
} from '../../shared/task-pair.js';

const AUTO_SESSION_ID_PREFIX = 'sup_auto_';
/** Sessions an explicit `task.autoProvision` call creates. Not `sup_auto_`: the automatic pool reaps its own children and must never touch these. */
const FORCED_SESSION_ID_PREFIX = SEND_AUTO_SESSION_ID_PREFIX;
export const SUPERVISION_AUTO_PROVISION_COOLDOWN_MS = 30_000;
export const SUPERVISION_AUTO_PROVISION_READY_TIMEOUT_MS = 15_000;
export const SUPERVISION_AUTO_PROVISION_IDLE_REAP_MS = 30 * 60_000;
export const SUPERVISION_AUTO_PROVISION_MAX_REAPS_PER_ATTEMPT = 1;
const SUPERVISION_AUTO_PROVISION_POLL_MS = 50;
const SUPERVISION_AUTO_PROVISION_REGISTRY_PAGE_SIZE = SUPERVISION_TASK_HOUSEKEEPING_MAX_BATCH_SIZE + 1;

export interface SupervisionAutoProvisionRequest {
  parentSessionName: string;
  pool: 'primary' | 'economy';
  requestedCapabilityId?: string;
  /**
   * A complete execution identity explicitly selected by a human/MCP caller.
   * Manual explicit provisioning may use this without a configured automatic
   * execution pool. Daemon-owned automatic supervision never may.
   */
  requestedExecutionConfig?: SupervisionExecutionConfig;
  /** Exact session-scoped identity contract for the provisioned Agent. */
  identityPrompt?: string;
  idempotencyKey: string;
  auditedSessionName?: string;
  strictCrossVendor?: boolean;
  /** Explicit tool calls are manual; daemon-owned callers must opt into this provenance. */
  provenance?: 'manual_explicit' | 'automatic_supervision';
  /**
   * An explicit `task.autoProvision` call: ALWAYS create a new session for this idempotency key, never reuse another one. No pool reuse,
   * no cooldown, no idle reaping, no pool work-concurrency or spawn gate; only the per-project cap of auto-created sessions applies.
   * The daemon's automatic supervision keeps its pool behaviour (it never sets this).
   */
  forceCreate?: boolean;
  /** Why the created session exists, recorded in its creation marker (default: explicit_create). */
  createdReason?: TaskPairCreatedSessionReason;
  /** Task-pair context used to prevent reusing a session assigned to another non-terminal open pair. */
  pairTaskId?: string;
  pairDependsOn?: readonly string[];
  /** Session names that must never be reused or reaped for this provisioning attempt. */
  excludeSessionNames?: readonly string[];
  /**
   * Task-pairs scheduler on-demand provisioning: bypasses the 30s pool-wide launch cooldown
   * and legacy small `maxSpawned` cap so queued/reassigned pairs can scale up to the project's
   * auto-created session limit (`TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT`) and `maxConcurrency`.
   */
  taskPairOnDemand?: boolean;
  /** Optional abort signal so timed-out queue attempts stop and discard newly created sessions. */
  signal?: AbortSignal;
}

export type SupervisionAutoProvisionResult =
  | {
      ok: true;
      target: SessionRecord;
      evidence: SupervisionProvisioningEvidence;
      auditRoutingReason?: 'cross_vendor_preferred' | 'same_family_degraded';
      auditDegradedReason?: SupervisionAuditDegradedReason;
    }
  | {
      ok: false;
      reason: SupervisionProvisionFailureReason;
      evidence: SupervisionProvisioningEvidence;
      auditDegradedReason?: SupervisionAuditDegradedReason;
    };

export interface SupervisionAutoProvisionDeps {
  now?: () => number;
  listSessions?: () => SessionRecord[];
  getSession?: (name: string) => SessionRecord | undefined;
  startSubSession?: (sub: SubSessionRecord) => Promise<void>;
  stopSubSession?: (sessionName: string) => Promise<boolean>;
  hasActiveSupervisionLease?: (sessionName: string) => boolean | Promise<boolean>;
  countActiveSupervisionAssignments?: (
    parent: SessionRecord,
    pool: SupervisionAutoProvisionRequest['pool'],
  ) => number | Promise<number>;
  wait?: (ms: number) => Promise<void>;
  readyTimeoutMs?: number;
  cooldownMs?: number;
  idleReapMs?: number;
}

const inFlight = new Map<string, Promise<SupervisionAutoProvisionResult>>();
const cooldownUntil = new Map<string, number>();

export function clearSupervisionAutoProvisionStateForTests(): void {
  inFlight.clear();
  cooldownUntil.clear();
  creationsInFlight.clear();
}

export function configuredPools(parent: SessionRecord) {
  // Execution pools are account-level policy. The session snapshot remains a
  // compatibility mirror, but the daemon's supervisor-defaults cache is the
  // authoritative source after Settings saves (and survives daemon restart).
  // Task-pair selection and auto-provisioning must use the same overlay as
  // send_message; otherwise the UI can show a checked pool while the pair
  // engine still reads an old sessions.json mirror.
  //
  // Read the raw field directly rather than through the strict snapshot
  // parser/extractor: a session's transportConfig can carry a perfectly
  // usable executionPools value while failing snapshot validation for an
  // unrelated reason (e.g. no `mode` set at all on an older/partial mirror).
  // Routing through the strict extractor here would silently discard a real
  // pool whenever that happens.
  const raw = parent.transportConfig?.[SUPERVISION_TRANSPORT_CONFIG_KEY];
  const rawExecutionPools = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>).executionPools
    : undefined;
  const local = normalizeSupervisionExecutionPools(rawExecutionPools);
  const executionPools = overlayCachedExecutionPools({ executionPools: local }).executionPools;
  const normalized = normalizeSupervisionExecutionPools(executionPools);
  return normalized.state === 'configured' ? normalized : undefined;
}

export function poolDefinition(parent: SessionRecord, pool: SupervisionAutoProvisionRequest['pool']) {
  const pools = configuredPools(parent);
  if (!pools) return undefined;
  return pool === 'primary' ? pools.primaryDevelopmentPool : pools.economyTaskPool;
}

function supportedConfigs(
  parent: SessionRecord,
  request: SupervisionAutoProvisionRequest,
): SupervisionExecutionConfig[] {
  if (request.provenance === 'manual_explicit' && request.requestedExecutionConfig) {
    const explicit = normalizeSupervisionExecutionConfig(request.requestedExecutionConfig);
    if (!explicit || (request.requestedCapabilityId && explicit.capabilityId !== request.requestedCapabilityId)) {
      return [];
    }
    return explicit.runtimeType === 'transport'
      && isTransportSessionAgentType(explicit.agentType)
      && resolveSharedPeerAuditProviderFamily({ providerId: explicit.agentType }) === explicit.providerFamily
      ? [explicit]
      : [];
  }
  const definition = poolDefinition(parent, request.pool);
  if (!definition) return [];
  const supported = definition.configs.filter((config) => (
    config.runtimeType === 'transport'
    && isTransportSessionAgentType(config.agentType)
    // The visible transport launcher selects its provider adapter by agentType.
    // Reject a mismatched claimed family up front instead of spawning a child
    // that can never satisfy the requested execution identity.
    && resolveSharedPeerAuditProviderFamily({ providerId: config.agentType }) === config.providerFamily
  ));
  return request.requestedCapabilityId
    ? supported.filter((config) => config.capabilityId === request.requestedCapabilityId)
    : supported;
}

function hasManualExplicitConfig(request: SupervisionAutoProvisionRequest): boolean {
  return request.provenance === 'manual_explicit'
    && Boolean(normalizeSupervisionExecutionConfig(request.requestedExecutionConfig));
}

function provisionedIdentityHash(identityPrompt?: string): string | undefined {
  return identityPrompt ? identityContentHash(identityPrompt) : undefined;
}

/** A session is the Agent for this identity when it was provisioned with it (the hash is stamped at creation; the text is never stored). */
function sessionMatchesProvisionedIdentity(session: SessionRecord, identityPrompt?: string): boolean {
  if (identityPrompt === undefined) return true;
  return session.provisionedIdentityHash === provisionedIdentityHash(identityPrompt);
}

export function configMatchesSession(
  config: SupervisionExecutionConfig,
  session: SessionRecord,
  identityPrompt?: string,
): boolean {
  const model = resolveEffectiveSessionModel(session);
  const isAgy = (t?: string) => t === AGY_SDK_PROVIDER_ID || t === 'agy';
  const agentTypeMatches = session.agentType === config.agentType
    || (isAgy(session.agentType) && isAgy(config.agentType));
  return agentTypeMatches
    && (session.runtimeType ?? 'process') === config.runtimeType
    && resolvePeerAuditProviderFamily(session) === config.providerFamily
    && typeof model === 'string'
    && supervisionExecutionModelMatches(session.agentType, config.model, model)
    && session.ccPreset === config.ccPresetId
    && sessionMatchesProvisionedIdentity(session, identityPrompt);
}

function matchingChildren(
  sessions: readonly SessionRecord[],
  parent: SessionRecord,
  config: SupervisionExecutionConfig,
  identityPrompt?: string,
): SessionRecord[] {
  return sessions.filter((session) => (
    session.parentSession === parent.name
    && session.role !== 'brain'
    && !session.executionCloneMetadata
    && !isSubSessionPinned(session)
    && configMatchesSession(config, session, identityPrompt)
  ));
}

function readyChildren(
  sessions: readonly SessionRecord[],
  parent: SessionRecord,
  config: SupervisionExecutionConfig,
  now: number,
  identityPrompt?: string,
  canReuseChild?: (session: SessionRecord) => boolean,
): SessionRecord[] {
  const availability = resolveDelegationTargets(
    delegationTargetInputs(sessions, { hasLiveRuntime: defaultHasBoundRuntime }),
    now,
  );
  return matchingChildren(sessions, parent, config, identityPrompt)
    .filter((session) => (
      !isSessionBeingDiscarded(session.name)
      && sessionIsReady(session, availability.get(session.name)?.availability)
      && (!canReuseChild || canReuseChild(session))
    ))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A launched session that can take work now: idle, with a logical identity and runtime epoch, and its provider not limited. */
function sessionIsReady(session: SessionRecord, availability: string | undefined): boolean {
  return session.state === 'idle'
    && Boolean(session.sessionInstanceId)
    && Boolean(session.runtimeEpoch)
    && availability === DELEGATION_AVAILABILITY.READY;
}

function configurationAvailability(
  sessions: readonly SessionRecord[],
  parent: SessionRecord,
  config: SupervisionExecutionConfig,
  now: number,
  identityPrompt?: string,
): 'available' | 'limited' | 'offline' {
  const matches = matchingChildren(sessions, parent, config, identityPrompt);
  if (matches.length > 0 && matches.every((session) => session.state === 'stopped' || session.state === 'error')) {
    return 'offline';
  }
  const syntheticKey = `__supervision_config_${config.capabilityId}`;
  const availability = resolveDelegationTargets([
    ...delegationTargetInputs(sessions, { hasLiveRuntime: defaultHasBoundRuntime }),
    { key: syntheticKey, agentType: config.agentType, sessionState: 'unknown' as const },
  ], now).get(syntheticKey);
  return availability?.availability === DELEGATION_AVAILABILITY.LIMITED ? 'limited' : 'available';
}

function attemptIdentity(request: SupervisionAutoProvisionRequest, config: SupervisionExecutionConfig): {
  attemptId: string;
  sessionName: string;
  subId: string;
} {
  const digest = createHash('sha256').update(JSON.stringify({
    parent: request.parentSessionName,
    pool: request.pool,
    capabilityId: config.capabilityId,
    idempotencyKey: request.idempotencyKey,
    identityHash: provisionedIdentityHash(request.identityPrompt) ?? null,
  })).digest('hex');
  const suffix = digest.slice(0, 16);
  const subId = `${request.forceCreate ? FORCED_SESSION_ID_PREFIX : AUTO_SESSION_ID_PREFIX}${suffix}`;
  return {
    attemptId: `supervision_provision_${digest.slice(0, 32)}`,
    sessionName: `deck_sub_${subId}`,
    subId,
  };
}

function failureEvidence(
  pool: SupervisionProvisionPool,
  reason: SupervisionProvisionFailureReason,
  config?: SupervisionExecutionConfig,
  extra: Partial<SupervisionProvisioningEvidence> = {},
): SupervisionProvisioningEvidence {
  return { selectedPool: pool, ...(config ? { selectedConfig: config } : {}), failureReason: reason, ...extra };
}

function isAutomaticChildOf(parent: SessionRecord, session: SessionRecord): boolean {
  return session.parentSession === parent.name
    && session.name.startsWith(`deck_sub_${AUTO_SESSION_ID_PREFIX}`);
}

/** Audit workers consume the primary development pool even though their label
 * is `Auto audit`. Labels are presentation, never capacity authority. */
function childConsumesPool(
  parent: SessionRecord,
  session: SessionRecord,
  pool: SupervisionAutoProvisionRequest['pool'],
): boolean {
  if (!isAutomaticChildOf(parent, session)) return false;
  return pool === 'economy' ? session.label === 'Auto economy' : session.label !== 'Auto economy';
}

export async function defaultHasActiveSupervisionLease(
  sessionName: string,
  registryOverride?: Pick<SupervisionTaskRegistry, 'list'>,
): Promise<boolean> {
  // On the `pairs` engine a session is leased while it is assigned to any
  // non-terminal open pair (including queued/paused), so pool reaping never
  // discards an owned participant before it starts.
  const pairs = await import('./task-pairs/engine.js');
  if (!registryOverride && pairs.isPairsEngineSession(sessionName)) {
    const { getTaskPairStore } = await import('./task-pairs/store.js');
    return Boolean(getTaskPairStore().findOpenPairParticipantConflict(sessionName));
  }
  const registry = registryOverride
    ?? (await import('./supervision-state-store.js')).getSupervisionTaskRegistry();
  let cursor: string | undefined;
  do {
    const page = registry.list({
      ownerSessionName: sessionName,
      includeArchived: true,
      cursor,
      limit: SUPERVISION_AUTO_PROVISION_REGISTRY_PAGE_SIZE,
    });
    for (const task of page) {
      if (task.assignments.some((assignment) => (
        assignment.identity.sessionName === sessionName
        && Boolean(assignment.leaseId)
        && !isTerminalSupervisionTaskStatus(assignment.status)
      ))) return true;
    }
    cursor = page.length === SUPERVISION_AUTO_PROVISION_REGISTRY_PAGE_SIZE
      ? page[page.length - 1]?.taskId
      : undefined;
  } while (cursor);
  return false;
}

export async function defaultCountActiveSupervisionAssignments(
  parent: SessionRecord,
  pool: SupervisionAutoProvisionRequest['pool'],
  registryOverride?: Pick<SupervisionTaskRegistry, 'countActiveLeasedAssignmentsByPool'>,
): Promise<number> {
  const pairs = await import('./task-pairs/engine.js');
  if (!registryOverride && pairs.isPairsEngineProject(parent.projectName)) {
    const { getTaskPairStore } = await import('./task-pairs/store.js');
    const { taskPairHoldsExecutionSlot } = await import('../../shared/task-pair-suspension.js');
    const { isSessionBusy } = await import('./task-pairs/pool.js');
    return getTaskPairStore().listActivePairs(parent.projectName).filter((pair) => (
      taskPairHoldsExecutionSlot(pair.state, isSessionBusy)
      && (pair.state.executorPool ?? 'primary') === pool
    )).length;
  }
  const registry = registryOverride
    ?? (await import('./supervision-state-store.js')).getSupervisionTaskRegistry();
  return registry.countActiveLeasedAssignmentsByPool({
    projectName: parent.projectName,
    pool,
  });
}

async function reapOneIdleAutomaticChild(
  parent: SessionRecord,
  request: SupervisionAutoProvisionRequest,
  deps: Required<Pick<SupervisionAutoProvisionDeps,
    'now' | 'listSessions' | 'getSession' | 'stopSubSession' | 'hasActiveSupervisionLease' | 'idleReapMs'>>,
): Promise<void> {
  const cutoff = deps.now() - deps.idleReapMs;
  const excluded = new Set(request.excludeSessionNames ?? []);
  const candidates = deps.listSessions()
    .filter((session) => childConsumesPool(parent, session, request.pool)
      && !excluded.has(session.name)
      && !isSubSessionPinned(session)
      && session.state === 'idle'
      && session.updatedAt <= cutoff)
    .sort((a, b) => a.updatedAt - b.updatedAt || a.name.localeCompare(b.name));
  let reaped = 0;
  for (const candidate of candidates) {
    if (await deps.hasActiveSupervisionLease(candidate.name)) continue;
    // Re-read the live record after the async lease check so a session pinned,
    // replaced, or woken while waiting is never reaped.
    const latest = deps.getSession(candidate.name);
    if (!latest
      || latest.state !== 'idle'
      || latest.updatedAt > cutoff
      || isSubSessionPinned(latest)
      || (candidate.sessionInstanceId && latest.sessionInstanceId && latest.sessionInstanceId !== candidate.sessionInstanceId)) {
      continue;
    }
    if (await deps.stopSubSession(candidate.name)) reaped += 1;
    if (reaped >= SUPERVISION_AUTO_PROVISION_MAX_REAPS_PER_ATTEMPT) break;
  }
}

const discardingSessions = new Set<string>();

/** True while an abandoned newly-created session is being stopped/removed (excludes it from new pair picks). */
export function isSessionBeingDiscarded(sessionName: string): boolean {
  return discardingSessions.has(sessionName);
}

/**
 * Shared safety gate for discarding a newly-created session after abort/timeout
 * or late completion across transport, process, and scheduler paths.
 *
 * Re-validates pin, expected instance id, and open-pair assignment synchronously
 * after any dynamic import and immediately before stopping, while marking the
 * session in `discardingSessions` so no concurrent pick can adopt it during teardown.
 */
export async function discardCreatedSessionIfUnassigned(
  sessionName: string,
  options: {
    expectedInstanceId?: string;
    getSession: (name: string) => SessionRecord | undefined;
    stopSubSession: (name: string) => Promise<unknown>;
  },
): Promise<boolean> {
  if (discardingSessions.has(sessionName)) return false;
  const { getInitializedTaskPairStore } = await import('./task-pairs/store.js');
  if (discardingSessions.has(sessionName)) return false;
  const canDiscardNow = (): boolean => {
    const latest = options.getSession(sessionName);
    if (latest && isSubSessionPinned(latest)) return false;
    if (options.expectedInstanceId && latest?.sessionInstanceId && latest.sessionInstanceId !== options.expectedInstanceId) {
      return false;
    }
    const store = getInitializedTaskPairStore();
    if (store?.findOpenPairParticipantConflict(sessionName)) return false;
    return true;
  };
  if (!canDiscardNow()) return false;
  discardingSessions.add(sessionName);
  try {
    // Re-check synchronously after marking so a pick/save that won the microtask race still protects the session.
    if (!canDiscardNow()) return false;
    await options.stopSubSession(sessionName);
    return true;
  } catch (error) {
    logger.warn({ err: error, sessionName }, 'auto-provision: could not discard unassigned session');
    return false;
  } finally {
    discardingSessions.delete(sessionName);
  }
}

async function discardHalfMade(
  deps: Required<Pick<SupervisionAutoProvisionDeps, 'getSession' | 'stopSubSession'>>,
  sessionName: string,
  expectedInstanceId?: string,
): Promise<void> {
  await discardCreatedSessionIfUnassigned(sessionName, {
    expectedInstanceId,
    getSession: deps.getSession,
    stopSubSession: deps.stopSubSession,
  });
}

async function provisionConfig(
  parent: SessionRecord,
  request: SupervisionAutoProvisionRequest,
  config: SupervisionExecutionConfig,
  deps: Required<Pick<SupervisionAutoProvisionDeps, 'now' | 'listSessions' | 'getSession' | 'startSubSession'
    | 'stopSubSession' | 'hasActiveSupervisionLease' | 'countActiveSupervisionAssignments'
    | 'wait' | 'readyTimeoutMs' | 'cooldownMs' | 'idleReapMs'>>,
  selectedPool: SupervisionProvisionPool,
  canReuseChild?: (session: SessionRecord) => boolean,
): Promise<SupervisionAutoProvisionResult> {
  const requestedIdentityHash = provisionedIdentityHash(request.identityPrompt) ?? '';
  const force = request.forceCreate === true;
  const onDemand = request.taskPairOnDemand === true;
  // Forced and task-pair on-demand creations share an in-flight launch only with a retry of the SAME idempotency key; two different keys are two sessions.
  const reservationKey = `${parent.name}\0${request.pool}\0${config.capabilityId}\0${requestedIdentityHash}${force || onDemand ? `\0id:${request.idempotencyKey}` : ''}`;
  const existingReservation = inFlight.get(reservationKey);
  if (existingReservation) return existingReservation;

  const operation = (async (): Promise<SupervisionAutoProvisionResult> => {
    const now = deps.now();
    // Forced: only the session THIS key already made counts as ready; any other idle session is none of this call's business.
    const forcedName = force ? attemptIdentity(request, config).sessionName : undefined;
    const existingReady = readyChildren(deps.listSessions(), parent, config, now, request.identityPrompt, canReuseChild)
      .find((candidate) => forcedName === undefined || candidate.name === forcedName);
    if (existingReady) {
      return {
        ok: true,
        target: existingReady,
        evidence: { selectedPool, selectedConfig: config, origin: 'reused' },
      };
    }

    const until = (force || onDemand) ? 0 : cooldownUntil.get(`${parent.name}\0${request.pool}`) ?? 0;
    if (until > now) {
      return { ok: false, reason: 'cooldown', evidence: failureEvidence(selectedPool, 'cooldown', config) };
    }
    const definition = poolDefinition(parent, request.pool);
    if (!definition && !hasManualExplicitConfig(request)) {
      return { ok: false, reason: 'pool_unconfigured', evidence: failureEvidence(selectedPool, 'pool_unconfigured', config) };
    }
    const identity = attemptIdentity(request, config);
    const existing = deps.getSession(identity.sessionName);
    if (existing && (isSubSessionPinned(existing)
      || isSessionBeingDiscarded(existing.name)
      || !configMatchesSession(config, existing, request.identityPrompt)
      || existing.parentSession !== parent.name || existing.role === 'brain'
      || request.excludeSessionNames?.includes(existing.name))) {
      return {
        ok: false,
        reason: 'identity_collision',
        evidence: failureEvidence(selectedPool, 'identity_collision', config, {
          provisionAttemptId: identity.attemptId,
          createdSessionName: identity.sessionName,
        }),
      };
    }
    const createdByAttempt = !existing;
    let createdInstanceId: string | undefined;

    if (force) {
      // An explicit creation is not pool work: the pool's work-concurrency and spawn gates, and reaping another session to make room,
      // do not apply. The one bound is the per-project cap of auto-created sessions, counted with the launches still in flight and
      // reserved right here (no await between the check and the reservation); a retry of the same key never counts against it.
      if (!existing && !reserveAutoCreatedSlot(parent.projectName, identity.sessionName, deps.listSessions(), TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT)) {
        return { ok: false, reason: 'auto_created_cap_reached', evidence: failureEvidence(selectedPool, 'auto_created_cap_reached', config) };
      }
    } else {
      let spawnedCount = deps.listSessions().filter((session) => (
        childConsumesPool(parent, session, request.pool)
      )).length;
      const controls = definition?.controls ?? DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS[request.pool];
      const maxSpawned = onDemand ? Math.max(controls.maxSpawned, TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT) : controls.maxSpawned;
      if (await deps.countActiveSupervisionAssignments(parent, request.pool) >= controls.maxConcurrency) {
        return { ok: false, reason: 'max_concurrency', evidence: failureEvidence(selectedPool, 'max_concurrency', config) };
      }
      if (onDemand && !existing && !reserveAutoCreatedSlot(parent.projectName, identity.sessionName, deps.listSessions(), TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT)) {
        return { ok: false, reason: 'auto_created_cap_reached', evidence: failureEvidence(selectedPool, 'auto_created_cap_reached', config) };
      }
      if (!existing && spawnedCount >= maxSpawned) {
        await reapOneIdleAutomaticChild(parent, request, deps);
        spawnedCount = deps.listSessions().filter((session) => (
          childConsumesPool(parent, session, request.pool)
        )).length;
      }
      if (!existing && spawnedCount >= maxSpawned) {
        if (onDemand) releaseAutoCreatedSlot(identity.sessionName);
        return { ok: false, reason: 'max_spawned', evidence: failureEvidence(selectedPool, 'max_spawned', config) };
      }
    }

    if (!existing) {
      if (request.signal?.aborted) {
        releaseAutoCreatedSlot(identity.sessionName);
        return {
          ok: false,
          reason: 'readiness_timeout',
          evidence: failureEvidence(selectedPool, 'readiness_timeout', config, {
            provisionAttemptId: identity.attemptId,
            createdSessionName: identity.sessionName,
          }),
        };
      }
      try {
        await deps.startSubSession({
          id: identity.subId,
          type: config.agentType,
          cwd: parent.projectDir,
          runtimeType: config.runtimeType,
          providerId: config.agentType,
          requestedModel: config.model,
          ...(config.ccPresetId ? { ccPreset: config.ccPresetId } : {}),
          ...(request.identityPrompt ? { identityPrompt: request.identityPrompt } : {}),
          ...(requestedIdentityHash ? { provisionedIdentityHash: requestedIdentityHash } : {}),
          parentSession: parent.name,
          fresh: true,
          label: `Auto ${selectedPool}`,
          ...((force || onDemand)
            ? {
              pairCreatedMetadata: {
                autoCreated: true,
                createdBy: parent.name,
                source: force ? SEND_AUTO_PROVISION_CREATED_SESSION_SOURCE : TASK_PAIR_CREATED_SESSION_SOURCE,
                ...(onDemand && request.pairTaskId ? { pairTaskId: request.pairTaskId } : {}),
                reason: request.createdReason ?? (force ? TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT : TASK_PAIR_CREATED_SESSION_REASONS.CONFIGURED_POOL),
                createdAt: deps.now(),
              } satisfies TaskPairCreatedSessionMetadata,
            }
            : {}),
        });
        if (request.signal?.aborted) {
          if (createdByAttempt) {
            const latestAfterLaunch = deps.getSession(identity.sessionName);
            if (!createdInstanceId && latestAfterLaunch?.sessionInstanceId) {
              createdInstanceId = latestAfterLaunch.sessionInstanceId;
            }
            await discardHalfMade(deps, identity.sessionName, createdInstanceId);
          }
          releaseAutoCreatedSlot(identity.sessionName);
          return {
            ok: false,
            reason: 'readiness_timeout',
            evidence: failureEvidence(selectedPool, 'readiness_timeout', config, {
              provisionAttemptId: identity.attemptId,
              createdSessionName: identity.sessionName,
            }),
          };
        }
        releaseAutoCreatedSlot(identity.sessionName);
      } catch (error) {
        logger.warn({
          err: error,
          parentSessionName: parent.name,
          createdSessionName: identity.sessionName,
          agentType: config.agentType,
          providerFamily: config.providerFamily,
          runtimeType: config.runtimeType,
          model: config.model,
        }, 'Supervision target auto-provision launch failed');
        if (!force && !onDemand) cooldownUntil.set(`${parent.name}\0${request.pool}`, deps.now() + deps.cooldownMs);
        // A launch that threw may still have left a record behind: no failure leaves a half-made session. The slot is released only
        // after it is gone, so a half-made session never makes room for one more.
        if ((force || onDemand) && createdByAttempt) await discardHalfMade(deps, identity.sessionName, createdInstanceId);
        releaseAutoCreatedSlot(identity.sessionName);
        return {
          ok: false,
          reason: 'launch_failed',
          evidence: failureEvidence(selectedPool, 'launch_failed', config, {
            provisionAttemptId: identity.attemptId,
            createdSessionName: identity.sessionName,
          }),
        };
      }
    }

    const deadline = deps.now() + deps.readyTimeoutMs;
    do {
      const latestRecord = deps.getSession(identity.sessionName);
      if (createdByAttempt && !createdInstanceId && latestRecord?.sessionInstanceId) {
        createdInstanceId = latestRecord.sessionInstanceId;
      }
      if (request.signal?.aborted) break;
      if (latestRecord && isSubSessionPinned(latestRecord)) {
        releaseAutoCreatedSlot(identity.sessionName);
        return {
          ok: false,
          reason: 'identity_collision',
          evidence: failureEvidence(selectedPool, 'identity_collision', config, {
            provisionAttemptId: identity.attemptId,
            createdSessionName: identity.sessionName,
          }),
        };
      }
      const current = readyChildren(deps.listSessions(), parent, config, deps.now(), request.identityPrompt)
        .find((candidate) => candidate.name === identity.sessionName);
      if (current) {
        if (!force && !onDemand) cooldownUntil.set(`${parent.name}\0${request.pool}`, deps.now() + deps.cooldownMs);
        return {
          ok: true,
          target: current,
          evidence: {
            selectedPool,
            selectedConfig: config,
            origin: createdByAttempt ? 'spawned' : 'reused',
            provisionAttemptId: identity.attemptId,
            createdSessionName: identity.sessionName,
          },
        };
      }
      if (deps.now() >= deadline) break;
      await deps.wait(SUPERVISION_AUTO_PROVISION_POLL_MS);
    } while (deps.now() <= deadline);
    if (!force && !onDemand) cooldownUntil.set(`${parent.name}\0${request.pool}`, deps.now() + deps.cooldownMs);
    if ((force || onDemand) && createdByAttempt) {
      await discardHalfMade(deps, identity.sessionName, createdInstanceId);
    }
    releaseAutoCreatedSlot(identity.sessionName);
    return {
      ok: false,
      reason: 'readiness_timeout',
      evidence: failureEvidence(selectedPool, 'readiness_timeout', config, {
        provisionAttemptId: identity.attemptId,
        createdSessionName: identity.sessionName,
      }),
    };
  })();

  inFlight.set(reservationKey, operation);
  try {
    return await operation;
  } finally {
    if (inFlight.get(reservationKey) === operation) inFlight.delete(reservationKey);
  }
}

// ---- the per-project cap of auto-created sessions -------------------------------------------------------------------------------------

/**
 * Sessions an auto-creation has started whose creation marker is not on the session record yet, keyed by session name. A transport
 * launch takes seconds and the marker is written only when it finishes, so counting marked sessions alone lets parallel creations all
 * see the same room and overshoot the cap. Each creation reserves its slot here, in the same synchronous run as the cap check and
 * before its first await, and releases it once the launch has settled (the marker is then on the record, or the half-made session is gone).
 */
const creationsInFlight = new Map<string, string>();

/** Every auto-created session of this project: those whose record carries the marker, plus those still being launched. */
export function autoCreatedCount(projectName: string, sessions: readonly SessionRecord[]): number {
  const names = new Set(listPairCreatedSessions(projectName, sessions).map((session) => session.name));
  for (const [sessionName, project] of creationsInFlight) if (project === projectName) names.add(sessionName);
  return names.size;
}

/** Check the cap and take a slot in one synchronous step; false means the project is full. A name already holding a slot keeps it. */
function reserveAutoCreatedSlot(projectName: string, sessionName: string, sessions: readonly SessionRecord[], max: number): boolean {
  if (creationsInFlight.has(sessionName)) return true;
  if (autoCreatedCount(projectName, sessions) >= max) return false;
  creationsInFlight.set(sessionName, projectName);
  return true;
}

function releaseAutoCreatedSlot(sessionName: string): void {
  creationsInFlight.delete(sessionName);
}

/** Test seam: how many creations currently hold a slot. */
export function autoCreatedSlotsInFlightForTests(): number { return creationsInFlight.size; }

// ---- sessions created by pair_create ------------------------------------------------------------------------------------------------


export type PairSubSessionFailureReason =
  | 'parent_unavailable' | 'cap_reached' | 'provider_limited' | 'provider_offline' | 'launch_failed' | 'readiness_timeout' | 'identity_collision'
  | 'not_daemon_process' | 'announce_failed' | 'session_not_live';

export interface PairSubSessionRequest {
  parentSessionName: string;
  config: SupervisionExecutionConfig;
  /** Marker stored on the new session record: who created it for which pair and role. `autoCreated` and `createdAt` are stamped here; `source` defaults to pair_create. */
  metadata: Omit<TaskPairCreatedSessionMetadata, 'autoCreated' | 'source' | 'createdAt'> & { source?: TaskPairCreatedSessionMetadata['source'] };
  label: string;
  /** Stable per pair and role: a retry derives the same session name and reuses the session instead of creating a second. */
  idempotencyKey: string;
  /** Optional abort signal so timed-out queue attempts stop and discard newly created sessions. */
  signal?: AbortSignal;
}

/**
 * `live: true` is a verified fact, not a hope: the record is in the daemon's store, it is ready, a transport session has its runtime in
 * THIS process, and the server was told (`announced`) - or there is no open server link, in which case the reconnect resync tells it
 * (`announced: false`). A result that cannot say this is a failure and the half-made session has been removed.
 */
export type PairSubSessionResult =
  | { ok: true; target: SessionRecord; created: boolean; live: true; announced: boolean }
  | { ok: false; reason: PairSubSessionFailureReason; detail?: string };

/**
 * Why this session is not a live pair participant right now, or undefined when it is: missing from the store, stopped/errored, or a
 * transport session without a runtime in this process. The one definition pair_create, the delivery receipts and the heartbeat share.
 */
export function pairSessionNotLiveReason(
  record: SessionRecord | undefined,
  hasRuntime: (session: SessionRecord) => boolean = defaultHasRuntime,
  hasLiveAgyRuntime: (session: SessionRecord) => boolean = defaultHasBoundRuntime,
): string | undefined {
  if (!record) return 'the session does not exist';
  if (record.state === 'stopped' || record.state === 'error') return `the session is ${record.state}`;
  if (isUnrecoverableAgySession({ ...record, hasLiveRuntime: () => hasLiveAgyRuntime(record) })) {
    return 'the Antigravity session cannot auto-resume (use /handoff or Start over)';
  }
  if (record.runtimeType === 'transport' && !hasRuntime(record)) return 'the session has no running runtime';
  return undefined;
}

function defaultHasRuntime(session: SessionRecord): boolean {
  return getTransportRuntime(session.name) !== undefined;
}

export function defaultHasBoundRuntime(session: SessionRecord): boolean {
  return Boolean(getTransportRuntime(session.name)?.providerSessionId);
}

/** Every sub-session of this project that pair_create created (the recycling selector, and the cap's count). */
export function listPairCreatedSessions(projectName: string, sessions: readonly SessionRecord[]): SessionRecord[] {
  return sessions.filter((session) => session.projectName === projectName && session.pairCreatedMetadata?.autoCreated === true);
}

function pairSessionIdentity(request: PairSubSessionRequest): { subId: string; sessionName: string } {
  const digest = createHash('sha256').update(JSON.stringify({
    parent: request.parentSessionName,
    capabilityId: request.config.capabilityId,
    idempotencyKey: request.idempotencyKey,
    role: request.metadata.role ?? null,
  })).digest('hex');
  const subId = `${TASK_PAIR_SESSION_ID_PREFIX}${digest.slice(0, 16)}`;
  return { subId, sessionName: `deck_sub_${subId}` };
}

/**
 * Create ONE sub-session for a pair (deterministic, never "decide whether to": the caller's rule already did). Shares the supervision
 * auto-provision launch path (`startSubSession`), its readiness test and its provider-availability check, but none of its policy that
 * assumes a daemon-owned automatic pool: no cooldown (a pair needs two sessions back to back), no in-flight sharing (two pairs must
 * never be handed one session), no idle reaping (closing is the recycling feature's job) and no pool controls. The session carries
 * `pairCreatedMetadata` from its first write. A failed launch or a readiness timeout stops the half-made session, so no failure leaves
 * one behind; the project cap (TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT) is checked before anything is launched.
 */
export async function createPairSubSession(
  request: PairSubSessionRequest,
  injected: SupervisionAutoProvisionDeps & {
    maxPerProject?: number;
    /** Test seams: what tells the server, whether a transport session has its runtime here, and whether this is a helper process. */
    announce?: (sessionName: string, id: string) => Promise<SubSessionAnnounceOutcome>;
    hasRuntime?: (session: SessionRecord) => boolean;
    nonDaemonProcess?: boolean;
  } = {},
): Promise<PairSubSessionResult> {
  // Only the daemon may create a pair's session: a stdio MCP child or CLI has a private session map and provider registry, so a session
  // it launches is invisible to the daemon and the server and dies with that process (the pair then names a session that does not exist).
  if (injected.nonDaemonProcess ?? isNonDaemonProcess()) {
    return { ok: false, reason: 'not_daemon_process', detail: 'pair sub-sessions are created by the daemon process only' };
  }
  const deps = {
    now: injected.now ?? Date.now,
    listSessions: injected.listSessions ?? (() => listSessions()),
    getSession: injected.getSession ?? getSession,
    startSubSession: injected.startSubSession ?? startSubSession,
    // The server link is passed so that, when the session had already been announced, the server and browsers hear `subsession.closed`.
    stopSubSession: injected.stopSubSession ?? (async (sessionName: string) => (await stopSubSession(sessionName, getActiveServerLink())).ok),
    wait: injected.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    readyTimeoutMs: injected.readyTimeoutMs ?? SUPERVISION_AUTO_PROVISION_READY_TIMEOUT_MS,
    maxPerProject: injected.maxPerProject ?? TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT,
    announce: injected.announce ?? ((_sessionName: string, id: string) => announceSubSession(getActiveServerLink(), id)),
    hasRuntime: injected.hasRuntime ?? defaultHasRuntime,
  };
  const parent = deps.getSession(request.parentSessionName);
  if (!parent || parent.role !== 'brain') return { ok: false, reason: 'parent_unavailable' };
  const { subId, sessionName } = pairSessionIdentity(request);
  const discard = async (expectedInstanceId?: string): Promise<void> => {
    await discardCreatedSessionIfUnassigned(sessionName, {
      expectedInstanceId,
      getSession: deps.getSession,
      stopSubSession: deps.stopSubSession,
    });
  };
  // The last gate before "created": the record is still in the store and has its runtime, then the server is told. Any miss removes the
  // session (a session this call did not create or that was pinned meanwhile is left alone) and reports it.
  const finishLive = async (ready: SessionRecord, created: boolean, expectedInstanceId?: string): Promise<PairSubSessionResult> => {
    const preAnnounce = deps.getSession(sessionName) ?? undefined;
    if (preAnnounce && (isSubSessionPinned(preAnnounce) || isSessionBeingDiscarded(sessionName))) {
      return { ok: false, reason: 'identity_collision', detail: sessionName };
    }
    const notLive = pairSessionNotLiveReason(preAnnounce, deps.hasRuntime, deps.hasRuntime);
    if (notLive) {
      if (created) await discard(expectedInstanceId);
      return { ok: false, reason: 'session_not_live', detail: `${sessionName}: ${notLive}` };
    }
    const outcome = await deps.announce(sessionName, subId);
    const postAnnounce = deps.getSession(sessionName) ?? undefined;
    if (postAnnounce && (isSubSessionPinned(postAnnounce) || isSessionBeingDiscarded(sessionName))) {
      return { ok: false, reason: 'identity_collision', detail: sessionName };
    }
    if (outcome === 'failed') {
      if (created) await discard(expectedInstanceId);
      return { ok: false, reason: 'announce_failed', detail: sessionName };
    }
    return { ok: true, target: postAnnounce ?? ready, created, live: true, announced: outcome === 'announced' };
  };
  const sessions = deps.listSessions();
  const existing = deps.getSession(sessionName);
  const createdByAttempt = !existing;
  let createdInstanceId: string | undefined;
  if (existing) {
    // A retry of the same create: never adopt, stop, or discard a pinned session.
    if (isSubSessionPinned(existing)
      || isSessionBeingDiscarded(existing.name)
      || existing.parentSession !== parent.name || existing.role === 'brain'
      || existing.pairCreatedMetadata?.pairTaskId !== request.metadata.pairTaskId) {
      return { ok: false, reason: 'identity_collision', detail: sessionName };
    }
    const availability = resolveDelegationTargets(
      delegationTargetInputs(sessions, { hasLiveRuntime: deps.hasRuntime }),
      deps.now(),
    );
    if (sessionIsReady(existing, availability.get(existing.name)?.availability)) {
      // A retry finds the session already there: it is still verified and announced again (idempotent on the server) before it is called live.
      return finishLive(existing, false);
    }
  }
  const status = configurationAvailability(sessions, parent, request.config, deps.now());
  if (status === 'limited') return { ok: false, reason: 'provider_limited' };
  if (status === 'offline') return { ok: false, reason: 'provider_offline' };
  // The slot is reserved here, in the same synchronous run as the cap check and before the first await: parallel creations (two
  // pairs, or a pair and a task.autoProvision) must not all see the room that the launches still in flight are about to use.
  if (!existing && !reserveAutoCreatedSlot(parent.projectName, sessionName, sessions, deps.maxPerProject)) {
    return { ok: false, reason: 'cap_reached', detail: `${deps.maxPerProject}` };
  }

  if (!existing) {
    if (request.signal?.aborted) {
      releaseAutoCreatedSlot(sessionName);
      return { ok: false, reason: 'readiness_timeout', detail: sessionName };
    }
    try {
      await deps.startSubSession({
        id: subId,
        type: request.config.agentType,
        cwd: parent.projectDir,
        runtimeType: request.config.runtimeType,
        providerId: request.config.agentType,
        requestedModel: request.config.model,
        ...(request.config.ccPresetId ? { ccPreset: request.config.ccPresetId } : {}),
        parentSession: parent.name,
        fresh: true,
        label: request.label,
        pairCreatedMetadata: { ...request.metadata, autoCreated: true, source: request.metadata.source ?? TASK_PAIR_CREATED_SESSION_SOURCE, createdAt: deps.now() },
      });
      if (request.signal?.aborted) {
        if (createdByAttempt) {
          const latestAfterLaunch = deps.getSession(sessionName);
          if (!createdInstanceId && latestAfterLaunch?.sessionInstanceId) {
            createdInstanceId = latestAfterLaunch.sessionInstanceId;
          }
          await discard(createdInstanceId);
        }
        releaseAutoCreatedSlot(sessionName);
        return { ok: false, reason: 'readiness_timeout', detail: sessionName };
      }
      releaseAutoCreatedSlot(sessionName);
    } catch (error) {
      logger.warn({ err: error, parentSessionName: parent.name, sessionName, model: request.config.model }, 'pair session creation: launch failed');
      if (createdByAttempt) await discard(createdInstanceId);
      releaseAutoCreatedSlot(sessionName);
      return { ok: false, reason: 'launch_failed', detail: error instanceof Error ? error.message : String(error) };
    }
  }
  const deadline = deps.now() + deps.readyTimeoutMs;
  do {
    const current = deps.getSession(sessionName);
    if (createdByAttempt && !createdInstanceId && current?.sessionInstanceId) {
      createdInstanceId = current.sessionInstanceId;
    }
    if (request.signal?.aborted) break;
    if (current && isSubSessionPinned(current)) {
      releaseAutoCreatedSlot(sessionName);
      return { ok: false, reason: 'identity_collision', detail: sessionName };
    }
    if (current && sessionIsReady(
      current,
      resolveDelegationTargets(
        delegationTargetInputs(deps.listSessions(), { hasLiveRuntime: deps.hasRuntime }),
        deps.now(),
      ).get(sessionName)?.availability,
    )) {
      return finishLive(current, createdByAttempt, createdInstanceId);
    }
    if (deps.now() >= deadline) break;
    await deps.wait(SUPERVISION_AUTO_PROVISION_POLL_MS);
  } while (deps.now() <= deadline);
  if (createdByAttempt) {
    await discard(createdInstanceId);
  }
  return { ok: false, reason: 'readiness_timeout', detail: sessionName };
}

function degradationFor(
  crossConfigs: readonly SupervisionExecutionConfig[],
  statuses: readonly ('available' | 'limited' | 'offline')[],
  provisionFailure?: SupervisionProvisionFailureReason,
): SupervisionAuditDegradedReason {
  if (provisionFailure === 'readiness_timeout') return 'cross_vendor_provision_timeout';
  if (provisionFailure) return 'cross_vendor_provision_failed';
  if (crossConfigs.length === 0) return 'no_cross_vendor_configured';
  if (statuses.length > 0 && statuses.every((status) => status === 'limited')) return 'cross_vendor_limited';
  if (statuses.length > 0 && statuses.every((status) => status === 'offline')) return 'cross_vendor_offline';
  return 'cross_vendor_unavailable';
}

export async function provisionSupervisionTarget(
  request: SupervisionAutoProvisionRequest,
  injected: SupervisionAutoProvisionDeps = {},
): Promise<SupervisionAutoProvisionResult> {
  const deps = {
    now: injected.now ?? Date.now,
    listSessions: injected.listSessions ?? (() => listSessions()),
    getSession: injected.getSession ?? getSession,
    startSubSession: injected.startSubSession ?? startSubSession,
    // The shared close also tells the server, so a discarded or reaped session leaves the browser's list too.
    stopSubSession: injected.stopSubSession ?? (async (sessionName: string) => (
      await closeSubSession(sessionName)
    ).ok),
    hasActiveSupervisionLease: injected.hasActiveSupervisionLease ?? defaultHasActiveSupervisionLease,
    countActiveSupervisionAssignments: injected.countActiveSupervisionAssignments
      ?? defaultCountActiveSupervisionAssignments,
    wait: injected.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    readyTimeoutMs: injected.readyTimeoutMs ?? SUPERVISION_AUTO_PROVISION_READY_TIMEOUT_MS,
    cooldownMs: injected.cooldownMs ?? SUPERVISION_AUTO_PROVISION_COOLDOWN_MS,
    idleReapMs: injected.idleReapMs ?? SUPERVISION_AUTO_PROVISION_IDLE_REAP_MS,
  };
  const parent = deps.getSession(request.parentSessionName);
  const selectedPool: SupervisionProvisionPool = request.auditedSessionName ? 'audit' : request.pool;
  if (!parent || parent.role !== 'brain') {
    return { ok: false, reason: 'parent_unavailable', evidence: failureEvidence(selectedPool, 'parent_unavailable') };
  }
  if (request.provenance === 'automatic_supervision'
    && !isAutomaticSupervisionEnabled(extractSessionSupervisionSnapshot(parent.transportConfig ?? null))) {
    return { ok: false, reason: 'no_selected_config', evidence: failureEvidence(selectedPool, 'no_selected_config') };
  }
  const definition = poolDefinition(parent, request.pool);
  if (!definition && !hasManualExplicitConfig(request)) {
    return { ok: false, reason: 'pool_unconfigured', evidence: failureEvidence(selectedPool, 'pool_unconfigured') };
  }
  const configs = supportedConfigs(parent, request);
  if (configs.length === 0) {
    const reason: SupervisionProvisionFailureReason = definition && definition.configs.length === 0
      ? 'no_selected_config' : 'unsupported_config';
    return { ok: false, reason, evidence: failureEvidence(selectedPool, reason) };
  }

  const excludedNames = new Set(request.excludeSessionNames ?? []);
  const sessions = deps.listSessions();
  const pairs = await import('./task-pairs/engine.js');
  const openPairStore = pairs.isPairsEngineProject(parent.projectName)
    ? (await import('./task-pairs/store.js')).getTaskPairStore()
    : undefined;
  const canReuseChild = (openPairStore || excludedNames.size > 0)
    ? (session: SessionRecord): boolean => (
        !excludedNames.has(session.name)
        && (!openPairStore || !openPairStore.findOpenPairParticipantConflict(session.name, {
          exceptTaskId: request.pairTaskId,
          dependsOn: request.pairDependsOn,
        }))
      )
    : undefined;
  const audited = request.auditedSessionName ? deps.getSession(request.auditedSessionName) : undefined;
  if (request.auditedSessionName && !audited) {
    return {
      ok: false,
      reason: 'audited_unavailable',
      evidence: failureEvidence(selectedPool, 'audited_unavailable'),
      auditDegradedReason: 'no_independent_session',
    };
  }
  if (!audited) {
    const ready = request.forceCreate
      ? undefined
      : configs.flatMap((config) => readyChildren(sessions, parent, config, deps.now(), request.identityPrompt, canReuseChild))[0];
    if (ready) {
      const config = configs.find((candidate) => configMatchesSession(candidate, ready, request.identityPrompt))!;
      return {
        ok: true,
        target: ready,
        evidence: { selectedPool, selectedConfig: config, origin: 'reused' },
      };
    }
    const config = configs[0]!;
    const status = configurationAvailability(sessions, parent, config, deps.now(), request.identityPrompt);
    if (status === 'limited' || status === 'offline') {
      const reason = status === 'limited' ? 'provider_limited' : 'provider_offline';
      return { ok: false, reason, evidence: failureEvidence(selectedPool, reason, config) };
    }
    return provisionConfig(parent, request, config, deps, selectedPool, canReuseChild);
  }

  const auditedFamily = resolvePeerAuditProviderFamily(audited);
  const crossConfigs = configs.filter((config) => config.providerFamily !== auditedFamily);
  const sameConfigs = configs.filter((config) => config.providerFamily === auditedFamily);
  const crossReady = request.forceCreate
    ? undefined
    : crossConfigs.flatMap((config) => readyChildren(sessions, parent, config, deps.now(), request.identityPrompt, canReuseChild))[0];
  if (crossReady) {
    const config = crossConfigs.find((candidate) => configMatchesSession(candidate, crossReady, request.identityPrompt))!;
    return {
      ok: true,
      target: crossReady,
      evidence: { selectedPool, selectedConfig: config, origin: 'reused' },
      auditRoutingReason: 'cross_vendor_preferred',
    };
  }

  const crossStatuses = crossConfigs.map((config) => configurationAvailability(
    sessions,
    parent,
    config,
    deps.now(),
    request.identityPrompt,
  ));
  const provisionableCross = crossConfigs.find((_config, index) => crossStatuses[index] === 'available');
  let crossFailure: SupervisionProvisionFailureReason | undefined;
  let crossEvidence: SupervisionProvisioningEvidence | undefined;
  if (provisionableCross) {
    const provisioned = await provisionConfig(parent, request, provisionableCross, deps, selectedPool, canReuseChild);
    if (provisioned.ok) return { ...provisioned, auditRoutingReason: 'cross_vendor_preferred' };
    crossFailure = provisioned.reason;
    crossEvidence = provisioned.evidence;
  }

  const degradedReason = degradationFor(crossConfigs, crossStatuses, crossFailure);
  if (request.strictCrossVendor) {
    return {
      ok: false,
      reason: crossFailure ?? (crossStatuses.includes('limited') ? 'provider_limited'
        : crossStatuses.includes('offline') ? 'provider_offline' : 'no_selected_config'),
      evidence: { ...(crossEvidence ?? failureEvidence(selectedPool, 'no_selected_config')), degradedReason },
      auditDegradedReason: degradedReason,
    };
  }

  const sameReady = request.forceCreate
    ? undefined
    : sameConfigs.flatMap((config) => readyChildren(deps.listSessions(), parent, config, deps.now(), request.identityPrompt, canReuseChild))
      .filter((session) => session.name !== audited.name)[0];
  if (sameReady) {
    const config = sameConfigs.find((candidate) => configMatchesSession(candidate, sameReady, request.identityPrompt))!;
    return {
      ok: true,
      target: sameReady,
      evidence: {
        ...(crossEvidence ?? { selectedPool, selectedConfig: config }),
        selectedConfig: config,
        origin: 'reused',
        createdSessionName: undefined,
        degradedReason,
      },
      auditRoutingReason: 'same_family_degraded',
      auditDegradedReason: degradedReason,
    };
  }

  const sameConfig = sameConfigs[0];
  if (sameConfig) {
    const status = configurationAvailability(deps.listSessions(), parent, sameConfig, deps.now());
    if (status === 'available') {
      const provisioned = await provisionConfig(parent, request, sameConfig, deps, selectedPool, canReuseChild);
      if (provisioned.ok && provisioned.target.name !== audited.name) {
        return {
          ...provisioned,
          evidence: { ...provisioned.evidence, degradedReason },
          auditRoutingReason: 'same_family_degraded',
          auditDegradedReason: degradedReason,
        };
      }
    }
  }

  return {
    ok: false,
    reason: crossFailure ?? 'no_selected_config',
    evidence: {
      ...(crossEvidence ?? failureEvidence(selectedPool, 'no_selected_config')),
      degradedReason: 'no_independent_session',
    },
    auditDegradedReason: 'no_independent_session',
  };
}
