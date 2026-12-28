import { isSubSessionPinned } from '../../../shared/subsession-pin.js';
import { taskPairSessionLabel } from '../../../shared/task-pair-display.js';
/**
 * Sub-sessions that pair_create creates for a pair.
 *
 * Deterministic resolution:
 * - For explicit `createExecutor` / `createAuditor`, always creates the requested session (defaulting to the configured pool's
 *   role config if a pool is configured, otherwise the Brain's own family secondary tier).
 * - When an execution pool IS configured (`configuredPools(parent)`), any unsettled role reuses an eligible idle pool member
 *   first; if none is idle and the pair is ready to start (below concurrency cap, no pending dependencies) and project cap allows,
 *   pair_create auto-creates the missing role-eligible session(s) from the target pool (preferring cross-vendor for auditor).
 * - When NO execution pool is configured, pair_create counts idle default sessions (same provider family as the Brain,
 *   secondary tier, not in an open pair) and creates exactly the missing number (`planDefaultCreations`).
 * Creations are capped per project (TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT); beyond the cap pair_create reuses idle
 * sessions or queues. The caller serializes plan + create + persist per Brain (runExclusive), so two simultaneous pair_creates
 * neither over-create nor share one session. Multiple creations in one call launch concurrently, and any failure removes every
 * session created in the call and reports why, with nothing persisted.
 */
import { getSession, listSessions, type SessionRecord } from '../../store/session-store.js';
import {
  TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT,
  TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT,
  TASK_PAIR_CREATED_SESSION_REASONS,
  TASK_PAIR_NO_AUDITOR,
  type TaskPairCreatedSessionReason,
} from '../../../shared/task-pair.js';
import { taskPairHoldsExecutionSlot } from '../../../shared/task-pair-suspension.js';
import {
  supervisionSecondaryLaunchModelOfFamily,
  type SupervisionExecutionConfig,
  type SupervisionExecutionPoolKind,
} from '../../../shared/supervision-execution-pool.js';
import { autoCreatedCount, configuredPools, createPairSubSession, poolDefinition, type PairSubSessionFailureReason, type PairSubSessionRequest, type PairSubSessionResult } from '../supervision-auto-provision.js';
import { getCachedNonDeveloperMode } from '../supervisor-defaults-cache.js';
import { resolveTaskPairMaxConcurrency } from './engine.js';
import { getInitializedTaskPairStore } from './store.js';
import {
  describeNoPoolDefaultShortfall,
  isSessionBusy,
  listTaskPairCandidates,
  providerFamilyOfSession,
  resolveBrainIdenticalProvisionConfig,
  resolveRequestedModelProvisionConfig,
  roleEligibleProvisionConfig,
  roleEligibleProvisionConfigs,
  sameModelId,
  sessionProviderFamily,
  type TaskPairPoolDeps,
} from './pool.js';

export type PairSessionRole = 'executor' | 'auditor';

/** What an explicit create asks for; both absent = configured pool entry (if configured) or the Brain's own provider family, secondary tier. */
export interface PairSessionCreateSpec {
  providerFamily?: string;
  model?: string;
}

export interface EnsurePairSessionsInput {
  brain: string;
  project: string;
  taskId: string;
  title?: string;
  dependsOn?: readonly string[];
  executionPool?: SupervisionExecutionPoolKind;
  executor?: string;
  auditor?: string;
  executorModel?: string;
  auditorModel?: string;
  createExecutor?: PairSessionCreateSpec;
  createAuditor?: PairSessionCreateSpec;
}

export interface CreatedPairSession {
  session: string;
  role: PairSessionRole;
  reason: TaskPairCreatedSessionReason;
  /** The server was told about the session before pair_create returned. False: no open server link, the reconnect resync tells it. */
  announced: boolean;
  /** False for a session an earlier attempt with the same idempotency key already made (a retry reuses it). */
  newlyCreated: boolean;
}

export type EnsurePairSessionsResult =
  | { ok: true; executor?: string; auditor?: string; created: CreatedPairSession[] }
  | { ok: false; error: string };

export interface PairSessionCreationDeps extends TaskPairPoolDeps {
  createSession?: (request: PairSubSessionRequest) => Promise<PairSubSessionResult>;
  stopSession?: (sessionName: string) => Promise<boolean>;
  maxPerProject?: number;
}

type ResolvedCandidateEntry = {
  config: SupervisionExecutionConfig;
  reason: TaskPairCreatedSessionReason;
};

function pushUniqueCandidate(
  out: ResolvedCandidateEntry[],
  config: SupervisionExecutionConfig | undefined,
  reason: TaskPairCreatedSessionReason,
): void {
  if (!config) return;
  if (out.some((entry) => entry.config.agentType === config.agentType && sameModelId(entry.config.model, config.model))) {
    return;
  }
  out.push({ config, reason });
}

function buildCreationCandidateConfigs(
  parent: SessionRecord,
  spec: PairSessionCreateSpec | undefined,
  options?: {
    role?: PairSessionRole;
    pool?: SupervisionExecutionPoolKind;
    avoidProviderFamily?: string;
    nonDeveloperMode?: boolean;
    deps?: TaskPairPoolDeps;
  },
): { ok: true; candidates: ResolvedCandidateEntry[] } | { ok: false; error: string } {
  const nonDeveloperMode = options?.nonDeveloperMode ?? options?.deps?.nonDeveloperMode ?? getCachedNonDeveloperMode();
  const targetPool: SupervisionExecutionPoolKind = options?.role === 'auditor' ? 'primary' : (options?.pool ?? 'primary');
  if (spec?.model) {
    const primaryDef = poolDefinition(parent, 'primary');
    const targetDef = targetPool === 'primary' ? primaryDef : poolDefinition(parent, targetPool);
    const poolMatch = targetDef?.configs.find((c) => sameModelId(c.model, spec.model!))
      ?? primaryDef?.configs.find((c) => sameModelId(c.model, spec.model!));
    const config = poolMatch ?? resolveRequestedModelProvisionConfig(spec.model);
    if (!config) return { ok: false, error: `model ${spec.model} cannot be launched (no known runtime for it); name a model such as sonnet or gpt-6-sol` };
    if (spec.providerFamily && config.providerFamily !== spec.providerFamily) {
      return { ok: false, error: `model ${spec.model} belongs to provider family ${config.providerFamily}, not ${spec.providerFamily}` };
    }
    return { ok: true, candidates: [{ config, reason: TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT }] };
  }

  const candidates: ResolvedCandidateEntry[] = [];
  if (!spec?.providerFamily && configuredPools(parent)) {
    const poolMatches = roleEligibleProvisionConfigs({
      brain: parent.name,
      role: options?.role ?? 'executor',
      pool: targetPool,
      ...(options?.avoidProviderFamily ? { avoidProviderFamily: options.avoidProviderFamily } : {}),
    }, {
      ...options?.deps,
      getSession: (name) => (name === parent.name ? parent : (options?.deps?.getSession ?? getSession)(name)),
    });
    for (const poolMatch of poolMatches) {
      pushUniqueCandidate(
        candidates,
        poolMatch,
        spec ? TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT : TASK_PAIR_CREATED_SESSION_REASONS.CONFIGURED_POOL,
      );
    }
    if (!nonDeveloperMode && candidates.length > 0) {
      // Preserve existing Developer Mode behavior: explicit pool match stays pool-scoped.
      return { ok: true, candidates: [candidates[0]!] };
    }
  }

  const family = spec?.providerFamily ?? sessionProviderFamily(parent);
  const secondaryModel = supervisionSecondaryLaunchModelOfFamily(family);
  const secondaryConfig = secondaryModel ? resolveRequestedModelProvisionConfig(secondaryModel) : undefined;
  const validSecondary = secondaryConfig && secondaryConfig.providerFamily === family ? secondaryConfig : undefined;
  if (validSecondary) {
    pushUniqueCandidate(
      candidates,
      validSecondary,
      spec ? TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT : TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT,
    );
    if (!nonDeveloperMode) {
      return { ok: true, candidates: [candidates[0]!] };
    }
  }

  if (nonDeveloperMode && (!spec?.providerFamily || spec.providerFamily === sessionProviderFamily(parent))) {
    const brainIdentical = resolveBrainIdenticalProvisionConfig(parent);
    pushUniqueCandidate(
      candidates,
      brainIdentical,
      spec ? TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT : TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT,
    );
  }

  if (candidates.length > 0) {
    return { ok: true, candidates };
  }
  if (!secondaryModel) return { ok: false, error: `provider family ${family} has no default secondary model that can be created automatically; name a model in createExecutor/createAuditor or create the sub-session yourself` };
  return { ok: false, error: `the default ${family} secondary model ${secondaryModel} has no launchable runtime here` };
}

/** The launch config for a created session: an explicit model, a configured pool role config, an explicit family's secondary model, or the Brain's own family's. */
export function resolveCreationConfig(
  parent: SessionRecord,
  spec: PairSessionCreateSpec | undefined,
  options?: {
    role?: PairSessionRole;
    pool?: SupervisionExecutionPoolKind;
    avoidProviderFamily?: string;
    nonDeveloperMode?: boolean;
    deps?: TaskPairPoolDeps;
  },
): { ok: true; config: SupervisionExecutionConfig } | { ok: false; error: string } {
  const resolved = buildCreationCandidateConfigs(parent, spec, options);
  if (!resolved.ok) return resolved;
  return { ok: true, config: resolved.candidates[0]!.config };
}

const REASON_TEXT: Record<PairSubSessionFailureReason, string> = {
  parent_unavailable: 'the Brain session is not available',
  cap_reached: `the per-project limit of pair-created sub-sessions is reached (${TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT} pairs)`,
  provider_limited: 'the provider is rate/usage limited right now',
  provider_offline: 'the provider is offline',
  launch_failed: 'the session failed to launch',
  readiness_timeout: 'the session did not become ready in time',
  identity_collision: 'a different session already uses the derived name',
  not_daemon_process: 'the session can only be created by the daemon process, not by this helper process',
  announce_failed: 'the server could not be told about the new session',
  session_not_live: 'the new session did not stay alive',
};

/**
 * How many sessions the default rule creates: the unsettled roles minus the idle default sessions that can serve them (never negative),
 * limited by the cap room left. Pure arithmetic over counts, so the rule is one testable line.
 */
export function planDefaultCreations(input: { unsettledRoles: number; idleDefaultSessions: number; capRoom: number }): number {
  return Math.max(0, Math.min(input.unsettledRoles - input.idleDefaultSessions, input.capRoom));
}

let testDeps: PairSessionCreationDeps = {};
/** Test seam: replaces the launch/stop/session-listing dependencies of every ensurePairSessions call (pair_create included). */
export function setPairSessionCreationDepsForTests(deps: PairSessionCreationDeps | undefined): void { testDeps = deps ?? {}; }

export async function ensurePairSessions(input: EnsurePairSessionsInput, injected: PairSessionCreationDeps = {}): Promise<EnsurePairSessionsResult> {
  const deps: PairSessionCreationDeps = { ...testDeps, ...injected };
  if (input.createExecutor && (input.executor || input.executorModel)) {
    return { ok: false, error: 'createExecutor cannot be combined with executor or executorModel' };
  }
  if (input.createAuditor && (input.auditor || input.auditorModel)) {
    return { ok: false, error: 'createAuditor cannot be combined with auditor or auditorModel' };
  }
  const parent = (deps.getSession ?? getSession)(input.brain);
  if (!parent) return { ok: false, error: 'the Brain session was not found' };
  const sessions = (deps.listSessions ?? (() => listSessions()))();
  const executorPool: SupervisionExecutionPoolKind = input.executionPool === 'economy' ? 'economy' : 'primary';
  const unconfigured = !configuredPools(parent);
  const maxPerProject = deps.maxPerProject ?? TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT;
  // Launches still in flight hold a slot too (the marker is written only when a launch finishes); createPairSubSession reserves atomically.
  const capRoom = Math.max(0, maxPerProject - autoCreatedCount(input.project, sessions));

  type PlannedEntry = {
    role: PairSessionRole;
    spec: PairSessionCreateSpec | undefined;
    pool: SupervisionExecutionPoolKind;
    reason: TaskPairCreatedSessionReason;
    config?: SupervisionExecutionConfig;
    candidates?: ResolvedCandidateEntry[];
  };
  const wanted: PlannedEntry[] = [];
  if (input.createExecutor) {
    wanted.push({ role: 'executor', spec: input.createExecutor, pool: executorPool, reason: TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT });
  }
  if (input.createAuditor) {
    wanted.push({ role: 'auditor', spec: input.createAuditor, pool: 'primary', reason: TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT });
  }
  if (wanted.length > capRoom) {
    return { ok: false, error: `cannot create ${wanted.length} sub-session(s): ${maxPerProject - capRoom} of the ${maxPerProject} allowed pair-created sub-sessions (${TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT} pairs of an executor and an auditor) already exist in this project. Name existing sessions instead, or close unused pair-created ones.` };
  }

  const nonDeveloperMode = deps.nonDeveloperMode ?? getCachedNonDeveloperMode();

  // Resolve explicit creations first so their provider family is known when picking/creating a cross-vendor auditor.
  let resolvedExecutorFamily: string | undefined = input.executor
    ? providerFamilyOfSession(input.executor, deps)
    : (input.executorModel ? resolveRequestedModelProvisionConfig(input.executorModel)?.providerFamily : undefined);
  for (const entry of wanted) {
    if (entry.role !== 'executor') continue;
    const resolved = buildCreationCandidateConfigs(parent, entry.spec, { role: 'executor', pool: entry.pool, nonDeveloperMode, deps });
    if (!resolved.ok) return { ok: false, error: `cannot create the ${entry.role}: ${resolved.error}` };
    entry.config = resolved.candidates[0]!.config;
    entry.candidates = resolved.candidates;
    resolvedExecutorFamily = entry.config.providerFamily;
  }

  const named = [input.executor, input.auditor].filter((entry): entry is string => !!entry && entry !== TASK_PAIR_NO_AUDITOR);
  let executorSettled = !!input.executor || !!input.executorModel || !!input.createExecutor;
  let auditorSettled = !!input.auditor || !!input.auditorModel || !!input.createAuditor;

  const store = getInitializedTaskPairStore();
  const openSlotCount = store
    ? store.listActivePairs(input.project).filter((pair) => (
        pair.state.brain === input.brain
        && taskPairHoldsExecutionSlot(pair.state, (name) => isSessionBusy(name, deps))
      )).length
    : 0;
  const maxConcurrency = store ? resolveTaskPairMaxConcurrency(input.brain) : Number.POSITIVE_INFINITY;
  const deferConfiguredPoolToQueue = (input.dependsOn?.length ?? 0) > 0 || openSlotCount >= maxConcurrency;

  let pickedExecutorName: string | undefined;
  let pickedAuditorName: string | undefined;

  if (unconfigured) {
    const unsettled: PairSessionRole[] = [];
    if (!executorSettled) unsettled.push('executor');
    if (!auditorSettled) unsettled.push('auditor');
    if (unsettled.length > 0) {
      const idle = listTaskPairCandidates({
        brain: input.brain, role: 'executor', pool: 'primary',
        exclude: new Set([input.brain, ...named]),
        exceptTaskId: input.taskId,
        dependsOn: input.dependsOn,
      }, deps).length;
      const count = planDefaultCreations({ unsettledRoles: unsettled.length, idleDefaultSessions: idle, capRoom: capRoom - wanted.length });
      // The roles served by an idle session are picked later by the normal pick; the LAST `count` roles get a created one.
      for (const role of unsettled.slice(unsettled.length - count)) {
        wanted.push({ role, spec: undefined, pool: role === 'auditor' ? 'primary' : executorPool, reason: TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT });
      }
    }
  } else if (!deferConfiguredPoolToQueue) {
    // Configured execution pool: reuse idle eligible pool members first (never double-assigning one session across both roles),
    // and auto-create any still-missing role from the pool so zero-session or busy-pool starts immediately without queueing.
    const reserved = new Set<string>([input.brain, ...named]);
    let remainingCap = capRoom - wanted.length;
    const poolLookupDeps: TaskPairPoolDeps = {
      ...deps,
      getSession: (name) => (name === input.brain ? parent : (deps.getSession ?? getSession)(name)),
    };

    if (!executorSettled) {
      const execCandidates = listTaskPairCandidates({
        brain: input.brain,
        role: 'executor',
        pool: executorPool,
        exclude: reserved,
        exceptTaskId: input.taskId,
        dependsOn: input.dependsOn,
      }, deps);
      if (execCandidates.length > 0) {
        const picked = execCandidates[0]!;
        pickedExecutorName = picked.name;
        reserved.add(picked.name);
        resolvedExecutorFamily = sessionProviderFamily(picked);
      } else if (remainingCap > 0) {
        const execConfig = roleEligibleProvisionConfig({
          brain: input.brain,
          role: 'executor',
          pool: executorPool,
        }, poolLookupDeps);
        if (execConfig || nonDeveloperMode) {
          const execPlan = buildCreationCandidateConfigs(parent, undefined, { role: 'executor', pool: executorPool, nonDeveloperMode, deps });
          if (execPlan.ok) {
            const primary = execPlan.candidates[0]!;
            wanted.push({
              role: 'executor',
              spec: undefined,
              pool: executorPool,
              reason: primary.reason,
              config: primary.config,
              candidates: execPlan.candidates,
            });
            remainingCap -= 1;
            resolvedExecutorFamily = primary.config.providerFamily;
          }
        }
      }
    }

    if (!auditorSettled) {
      const audCandidates = listTaskPairCandidates({
        brain: input.brain,
        role: 'auditor',
        pool: 'primary',
        exclude: reserved,
        avoidProviderFamily: resolvedExecutorFamily,
        exceptTaskId: input.taskId,
        dependsOn: input.dependsOn,
      }, deps);
      if (audCandidates.length > 0) {
        const picked = audCandidates[0]!;
        pickedAuditorName = picked.name;
        reserved.add(picked.name);
      } else if (remainingCap > 0) {
        const audConfig = roleEligibleProvisionConfig({
          brain: input.brain,
          role: 'auditor',
          pool: 'primary',
          avoidProviderFamily: resolvedExecutorFamily,
        }, poolLookupDeps);
        if (audConfig || nonDeveloperMode) {
          const audPlan = buildCreationCandidateConfigs(parent, undefined, {
            role: 'auditor',
            pool: 'primary',
            ...(resolvedExecutorFamily ? { avoidProviderFamily: resolvedExecutorFamily } : {}),
            nonDeveloperMode,
            deps,
          });
          if (audPlan.ok) {
            const primary = audPlan.candidates[0]!;
            wanted.push({
              role: 'auditor',
              spec: undefined,
              pool: 'primary',
              reason: primary.reason,
              config: primary.config,
              candidates: audPlan.candidates,
            });
            remainingCap -= 1;
          }
        }
      }
    }
  }

  // Resolve all remaining wanted configs synchronously BEFORE launching any session so an invalid spec fails fast without creating orphans.
  const orderedWanted = [...wanted].sort((a, b) => (a.role === 'executor' ? 0 : 1) - (b.role === 'executor' ? 0 : 1));
  const planned: Array<{ entry: PlannedEntry; candidates: ResolvedCandidateEntry[] }> = [];
  for (const entry of orderedWanted) {
    const resolved = entry.candidates
      ? { ok: true as const, candidates: entry.candidates }
      : buildCreationCandidateConfigs(parent, entry.spec, {
          role: entry.role,
          pool: entry.pool,
          ...(entry.role === 'auditor' && resolvedExecutorFamily ? { avoidProviderFamily: resolvedExecutorFamily } : {}),
          nonDeveloperMode,
          deps,
        });
    if (!resolved.ok) return { ok: false, error: `cannot create the ${entry.role}: ${resolved.error}` };
    const candidates = entry.config
      ? [{ config: entry.config, reason: entry.reason }, ...resolved.candidates.filter((c) => !(c.config.agentType === entry.config!.agentType && sameModelId(c.config.model, entry.config!.model)))]
      : resolved.candidates;
    planned.push({ entry, candidates });
  }

  const created: CreatedPairSession[] = [];
  const stop = (): Promise<void> => discardCreatedPairSessions(created, deps);
  if (planned.length > 0) {
    const createSession = deps.createSession
      ?? ((request) => createPairSubSession(request, deps.maxPerProject === undefined ? {} : { maxPerProject: deps.maxPerProject }));
    const settled = await Promise.allSettled(planned.map(async ({ entry, candidates }) => {
      let lastAttempt: PairSubSessionResult = { ok: false, reason: 'launch_failed', detail: 'no candidate configs' };
      let lastReason = entry.reason;
      for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i]!;
        let attempt: PairSubSessionResult;
        try {
          attempt = await createSession({
            parentSessionName: input.brain,
            config: candidate.config,
            label: taskPairSessionLabel(entry.role),
            idempotencyKey: i === 0 ? `${input.taskId}:${entry.role}` : `${input.taskId}:${entry.role}:fallback-${i}`,
            metadata: { createdBy: input.brain, pairTaskId: input.taskId, role: entry.role, reason: candidate.reason },
          });
        } catch (err) {
          attempt = { ok: false, reason: 'launch_failed', detail: err instanceof Error ? err.message : String(err) };
        }
        lastAttempt = attempt;
        lastReason = candidate.reason;
        if (attempt.ok) {
          return { entry, result: attempt, reason: candidate.reason };
        }
        if (attempt.reason === 'cap_reached' || attempt.reason === 'parent_unavailable') {
          break;
        }
        if (!nonDeveloperMode) {
          break;
        }
      }
      return { entry, result: lastAttempt, reason: lastReason };
    }));
    let failureError: string | undefined;
    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i]!;
      const entry = planned[i]!.entry;
      if (outcome.status === 'rejected') {
        const detail = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        failureError ??= `cannot create the ${entry.role} sub-session: ${REASON_TEXT.launch_failed}${detail ? ` (${detail})` : ''}. Nothing was created for this pair. Name an existing session, free up quota, or configure the pool with execution_pool_set.`;
        continue;
      }
      const { result, reason } = outcome.value;
      if (!result.ok) {
        failureError ??= `cannot create the ${entry.role} sub-session: ${REASON_TEXT[result.reason]}${result.detail ? ` (${result.detail})` : ''}. Nothing was created for this pair. Name an existing session, free up quota, or configure the pool with execution_pool_set.`;
        continue;
      }
      created.push({ session: result.target.name, role: entry.role, reason, announced: result.announced === true, newlyCreated: result.created });
    }
    if (failureError) {
      await stop();
      return { ok: false, error: failureError };
    }
  }

  const createdExecutor = created.find((entry) => entry.role === 'executor')?.session;
  const createdAuditor = created.find((entry) => entry.role === 'auditor')?.session;
  const canSettleBoth = (!!input.executor || !!createdExecutor || !!pickedExecutorName)
    && (!!input.auditor || !!createdAuditor || !!pickedAuditorName);
  const executor = input.executor ?? createdExecutor ?? (canSettleBoth ? pickedExecutorName : undefined);
  const auditor = input.auditor ?? createdAuditor ?? (canSettleBoth ? pickedAuditorName : undefined);
  executorSettled = executorSettled || !!executor;
  auditorSettled = auditorSettled || !!auditor;
  // The cap may have left roles the existing sessions cannot fill either: say so now, before anything is persisted.
  const shortfall = describeNoPoolDefaultShortfall({
    brain: input.brain, executorNamed: executorSettled, auditorNamed: auditorSettled,
    named: [executor, auditor].filter((entry): entry is string => !!entry && entry !== TASK_PAIR_NO_AUDITOR),
  }, deps);
  if (shortfall) {
    await stop();
    return { ok: false, error: `${shortfall} (pair-created sub-sessions are limited to ${TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT} pairs, ${maxPerProject} sessions, per project; ${capRoom} slot(s) were free)` };
  }
  return { ok: true, ...(executor ? { executor } : {}), ...(auditor ? { auditor } : {}), created };
}

/**
 * Remove sessions a failed pair_create made (best effort: the error being reported is what matters). A pair_create call must leave
 * nothing behind on ANY failure path - the ones in this module and the ones after it (persisting the pair, verifying the sessions).
 */
export async function discardCreatedPairSessions(created: readonly CreatedPairSession[], deps: Pick<PairSessionCreationDeps, 'stopSession'> = {}): Promise<void> {
  for (const entry of created) {
    // Never stop a session that was pinned after creation.
    if (isSubSessionPinned(getSession(entry.session))) continue;
    try { await (deps.stopSession ?? testDeps.stopSession ?? defaultStop)(entry.session); } catch { /* best effort */ }
  }
}

async function defaultStop(sessionName: string): Promise<boolean> {
  const { stopSubSession } = await import('../subsession-manager.js');
  const { getActiveServerLink } = await import('../active-server-link.js');
  return (await stopSubSession(sessionName, getActiveServerLink())).ok;
}
