import { useSyncExternalStore } from 'preact/compat';
import {
  applyExecutionPoolModelSwitches,
  type ExecutionPoolModelSwitchRule,
} from '@shared/execution-pool-mcp.js';
import { SUPERVISION_DEFAULTS_SCOPE, type SupervisorDefaultsWritableScope } from '@shared/supervision-config.js';
import {
  buildSupervisionExecutionCapabilityId,
  type SupervisionExecutionConfig,
  type SupervisionExecutionPoolKind,
  type SupervisionExecutionPoolsConfig,
} from '@shared/supervision-execution-pool.js';
import {
  switchExecutionPoolModels,
  type ExecutionPoolBatchSwitchApiResult,
} from './api.js';

export type QuickSwitchFeedbackState =
  | { status: 'switching'; fromModel: string; toModel: string }
  | { status: 'success'; result: ExecutionPoolBatchSwitchApiResult; toModel: string }
  | { status: 'error'; message: string };

export interface InFlightQuickSwitch {
  taskKey: string;
  pool: SupervisionExecutionPoolKind;
  capabilityId: string;
  targetCapabilityId: string;
  agentType: string;
  providerFamily: string;
  runtimeType: SupervisionExecutionConfig['runtimeType'];
  fromModel: string;
  toModel: string;
  ccPresetId?: string;
  isChecked: boolean;
  sessionNames?: readonly string[];
  scope: SupervisorDefaultsWritableScope;
  phase: 'saving_draft' | 'switching';
  /** Actual confirmed scope written by a concurrent Save PUT that projected this exact entry. */
  committedByConcurrentSaveScope: SupervisorDefaultsWritableScope | null;
  startedAt: number;
}

export interface CompletedQuickSwitchEvent {
  version: number;
  taskKey: string;
  pool: SupervisionExecutionPoolKind;
  capabilityId: string;
  targetCapabilityId: string;
  fromModel: string;
  toModel: string;
  ccPresetId?: string;
  isChecked: boolean;
  scope: SupervisorDefaultsWritableScope;
  ok: boolean;
  draftSaved: boolean;
  result?: ExecutionPoolBatchSwitchApiResult;
  accountUpdateFailureReason?: string;
}

export interface ExecutionPoolQuickSwitchScopeSnapshot {
  inFlightByKey: Readonly<Record<string, InFlightQuickSwitch>>;
  feedbackByPool: Readonly<Partial<Record<SupervisionExecutionPoolKind, QuickSwitchFeedbackState | null>>>;
  completedVersion: number;
  completedEvents: readonly CompletedQuickSwitchEvent[];
}

export interface StartExecutionPoolQuickSwitchParams {
  serverId: string;
  sessionName: string;
  pool: SupervisionExecutionPoolKind;
  config: SupervisionExecutionConfig;
  toModel: string;
  isChecked: boolean;
  sessionNames?: readonly string[];
  scope: SupervisorDefaultsWritableScope;
  /** Optional pre-flight draft save for checked entries with unsaved changes. */
  saveDraft?: () => Promise<{
    effectiveScope: SupervisorDefaultsWritableScope;
    accountUpdateFailed?: boolean;
    accountUpdateFailureReason?: string;
  }>;
}

export interface StartExecutionPoolQuickSwitchResult {
  started: boolean;
  taskKey?: string;
  reason?: 'already_switching' | 'invalid_scope';
  promise?: Promise<void>;
}

const MAX_COMPLETED_EVENTS = 50;

const EMPTY_SNAPSHOT: ExecutionPoolQuickSwitchScopeSnapshot = Object.freeze({
  inFlightByKey: Object.freeze({}),
  feedbackByPool: Object.freeze({}),
  completedVersion: 0,
  completedEvents: Object.freeze([]),
});

import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './stores/auth-scope.js';

const scopeSnapshots = new Map<string, ExecutionPoolQuickSwitchScopeSnapshot>();
const scopeListeners = new Map<string, Set<() => void>>();
// Tracks in-flight concurrent PUT promises per (scopeKey, taskKey) so a projected
// switch waits for actual DB commit/failure before deciding whether to use sessionsOnly.
const pendingPreCommits = new Map<string, Map<string, Set<Promise<void>>>>();
// Serializes full-defaults PUT writes per scopeKey in FIFO order so an older snapshot
// cannot commit after a newer snapshot and roll back already-confirmed switches.
const scopeSaveQueues = new Map<string, Promise<void>>();
let quickSwitchGeneration = 0;
let authCleanupRegistered = false;

export function clearExecutionPoolQuickSwitchStore(): void {
  quickSwitchGeneration += 1;
  scopeSnapshots.clear();
  pendingPreCommits.clear();
  scopeSaveQueues.clear();
  for (const listeners of scopeListeners.values()) {
    for (const listener of [...listeners]) listener();
  }
}

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearExecutionPoolQuickSwitchStore);
}

export function buildExecutionPoolQuickSwitchScopeKey(
  serverId: string,
  sessionName: string,
  scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
): string {
  ensureAuthCleanup();
  const s = serverId.trim();
  const n = sessionName.trim();
  if (!s || !n) return '';
  return `${getCurrentAuthScopeKey(scope?.externalRelayOrigin, scope?.accountUserId)}\0${s}\0${n}`;
}

export function buildQuickSwitchTaskKey(
  pool: SupervisionExecutionPoolKind,
  capabilityId: string,
  isChecked: boolean,
): string {
  return isChecked ? `checked:${pool}:${capabilityId}` : `unchecked:${capabilityId}`;
}

function getSnapshot(scopeKey: string): ExecutionPoolQuickSwitchScopeSnapshot {
  if (!scopeKey) return EMPTY_SNAPSHOT;
  return scopeSnapshots.get(scopeKey) ?? EMPTY_SNAPSHOT;
}

function updateSnapshot(
  scopeKey: string,
  updater: (current: ExecutionPoolQuickSwitchScopeSnapshot) => ExecutionPoolQuickSwitchScopeSnapshot,
): ExecutionPoolQuickSwitchScopeSnapshot {
  const prev = getSnapshot(scopeKey);
  const next = updater(prev);
  scopeSnapshots.set(scopeKey, next);
  const listeners = scopeListeners.get(scopeKey);
  if (listeners) {
    for (const listener of [...listeners]) {
      listener();
    }
  }
  return next;
}

function subscribeScope(scopeKey: string, listener: () => void): () => void {
  if (!scopeKey) return () => undefined;
  let set = scopeListeners.get(scopeKey);
  if (!set) {
    set = new Set();
    scopeListeners.set(scopeKey, set);
  }
  set.add(listener);
  return () => {
    const current = scopeListeners.get(scopeKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      scopeListeners.delete(scopeKey);
    }
  };
}

export function useExecutionPoolQuickSwitchState(scopeKey: string): ExecutionPoolQuickSwitchScopeSnapshot {
  return useSyncExternalStore(
    (listener) => subscribeScope(scopeKey, listener),
    () => getSnapshot(scopeKey),
  );
}

function sessionsOverlap(
  a?: readonly string[],
  b?: readonly string[],
): boolean {
  if (!a || a.length === 0 || !b || b.length === 0) return false;
  const setA = new Set(a);
  return b.some((name) => setA.has(name));
}

/**
 * Find an in-flight quick-switch affecting the given pool row, recognizing BOTH the
 * source capabilityId (before server commit) and the target capabilityId (after server
 * commits config while daemon is still switching live sessions).
 * - Checked cards match strictly within the same `pool` so identical IDs in primary and
 *   economy pools remain completely independent tasks.
 * - Unchecked cards match across pools by capabilityId or overlapping live sessions so
 *   the same live sub-sessions are never switched twice concurrently.
 */
export function findInFlightQuickSwitch(
  inFlightByKey: Readonly<Record<string, InFlightQuickSwitch>>,
  target: {
    pool: SupervisionExecutionPoolKind;
    capabilityId: string;
    isChecked: boolean;
    sessionNames?: readonly string[];
  },
): InFlightQuickSwitch | null {
  const entries = Object.values(inFlightByKey);
  for (const entry of entries) {
    // 1. Direct source capability match.
    if (entry.capabilityId === target.capabilityId) {
      if (!entry.isChecked || !target.isChecked || entry.pool === target.pool) {
        return entry;
      }
    }
    // 2. Live session overlap for unchecked cross-pool switching.
    if (!entry.isChecked && !target.isChecked && sessionsOverlap(entry.sessionNames, target.sessionNames)) {
      return entry;
    }
    // 3. Target capability match after server commits the new model/ID while daemon
    // is still finishing the live session switch.
    if (entry.targetCapabilityId === target.capabilityId && entry.pool === target.pool && entry.isChecked === target.isChecked) {
      const hasEntrySessions = Boolean(entry.sessionNames && entry.sessionNames.length > 0);
      const hasTargetSessions = Boolean(target.sessionNames && target.sessionNames.length > 0);
      if (hasEntrySessions && hasTargetSessions) {
        if (sessionsOverlap(entry.sessionNames, target.sessionNames)) return entry;
      } else if (entry.isChecked && !hasTargetSessions) {
        // After server updates config to targetCapabilityId (before daemon finishes switching
        // live sessions), the new target row renders as configured-only without sessionNames.
        return entry;
      } else if (!hasEntrySessions && !hasTargetSessions) {
        return entry;
      }
    }
  }
  return null;
}

/**
 * Project in-flight checked quick-switches matching `targetScope` onto a pools config
 * using the canonical shared switch applier. Only entries ACTUALLY matched and modified
 * (`applied.updatedEntries`) are returned as `projectedTaskKeys`, never unmatched rules.
 * Callers saving a card's own pre-flight draft MUST pass `excludeTaskKey`.
 */
export function projectInFlightQuickSwitchesOntoPools(
  pools: SupervisionExecutionPoolsConfig,
  inFlightByKey: Readonly<Record<string, InFlightQuickSwitch>>,
  targetScope: SupervisorDefaultsWritableScope,
  options?: { excludeTaskKey?: string },
): { nextPools: SupervisionExecutionPoolsConfig; projectedTaskKeys: string[] } {
  const candidates: InFlightQuickSwitch[] = [];
  const rules: ExecutionPoolModelSwitchRule[] = [];
  for (const entry of Object.values(inFlightByKey)) {
    if (!entry.isChecked || entry.scope !== targetScope || entry.fromModel === entry.toModel) continue;
    if (options?.excludeTaskKey && entry.taskKey === options.excludeTaskKey) continue;
    candidates.push(entry);
    rules.push({
      pool: entry.pool,
      capabilityId: entry.capabilityId,
      ...(entry.ccPresetId ? { ccPresetId: entry.ccPresetId } : {}),
      provider: entry.agentType,
      fromModel: entry.fromModel,
      toModel: entry.toModel,
    });
  }
  if (rules.length === 0) return { nextPools: pools, projectedTaskKeys: [] };
  const applied = applyExecutionPoolModelSwitches(pools, rules);
  if (!applied.ok || applied.updatedEntries.length === 0) {
    return { nextPools: pools, projectedTaskKeys: [] };
  }
  const projectedTaskKeys: string[] = [];
  for (const updated of applied.updatedEntries) {
    const matched = candidates.find(
      (entry) => entry.pool === updated.pool
        && entry.capabilityId === updated.before.capabilityId
        && entry.toModel === updated.after.model,
    );
    if (matched && !projectedTaskKeys.includes(matched.taskKey)) {
      projectedTaskKeys.push(matched.taskKey);
    }
  }
  return { nextPools: applied.nextPools, projectedTaskKeys };
}

/**
 * Serialize full-defaults PUT writes for the same scopeKey in FIFO order so an
 * older snapshot can never commit after a newer snapshot and roll back models.
 */
export function enqueueScopedDefaultsSave<T>(
  scopeKey: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!scopeKey) return run();
  const prev = scopeSaveQueues.get(scopeKey) ?? Promise.resolve();
  const resultPromise = prev.then(run, run);
  const tail = resultPromise.then(
    () => undefined,
    () => undefined,
  );
  scopeSaveQueues.set(scopeKey, tail);
  void tail.finally(() => {
    if (scopeSaveQueues.get(scopeKey) === tail) {
      scopeSaveQueues.delete(scopeKey);
    }
  });
  return resultPromise;
}

/**
 * Update an in-flight quick-switch task's scope immediately (for example, when its
 * pre-flight draft PUT downgraded from 'account' to 'device') before releasing a
 * queued save slot so subsequent queued PUTs project onto the actual written scope.
 */
export function updateInFlightQuickSwitchScope(
  scopeKey: string,
  taskKey: string,
  scope: SupervisorDefaultsWritableScope,
): void {
  if (!scopeKey || !taskKey) return;
  updateSnapshot(scopeKey, (prev) => {
    const live = prev.inFlightByKey[taskKey];
    if (!live || live.scope === scope) return prev;
    return {
      ...prev,
      inFlightByKey: {
        ...prev.inFlightByKey,
        [taskKey]: { ...live, scope },
      },
    };
  });
}

/**
 * Apply completed successful checked quick-switches recorded for `targetScope`
 * after `sinceVersion` onto a pools snapshot captured before a queued PUT waited.
 */
export function applyCompletedQuickSwitchesSince(
  pools: SupervisionExecutionPoolsConfig,
  completedEvents: readonly CompletedQuickSwitchEvent[],
  sinceVersion: number,
  targetScope: SupervisorDefaultsWritableScope,
): SupervisionExecutionPoolsConfig {
  let next = pools;
  for (const event of completedEvents) {
    if (event.version <= sinceVersion) continue;
    if (!event.isChecked || !event.ok || event.scope !== targetScope) continue;
    if (event.result && !event.result.configUpdated && !event.result.changed) continue;
    next = applyCompletedQuickSwitchToPools(next, event);
  }
  return next;
}

/**
 * Register a pending concurrent full-defaults Save PUT that projected `taskKeys`.
 * Projected switches wait on this PUT's actual outcome:
 * - On `resolveCommitted(actualWrittenScope)`: marks entries in `taskKeys` whose
 *   `scope === actualWrittenScope` as committed, AND invalidates any previously
 *   committed checked entry on `actualWrittenScope` that was NOT in `taskKeys`
 *   (because an unprojected full-defaults PUT may have overwritten it).
 * - On `resolveAborted()`: releases barriers without altering committed flags.
 */
export function registerPendingConcurrentSave(
  scopeKey: string,
  taskKeys: readonly string[],
): {
  resolveCommitted: (actualWrittenScope: SupervisorDefaultsWritableScope) => void;
  resolveAborted: () => void;
} {
  if (!scopeKey) {
    return { resolveCommitted: () => undefined, resolveAborted: () => undefined };
  }
  const projectedKeys = new Set(taskKeys);
  const currentInFlightCheckedKeys = Object.values(getSnapshot(scopeKey).inFlightByKey)
    .filter((entry) => entry.isChecked)
    .map((entry) => entry.taskKey);
  const barrierKeys = [...new Set([...projectedKeys, ...currentInFlightCheckedKeys])];
  if (barrierKeys.length === 0) {
    return { resolveCommitted: () => undefined, resolveAborted: () => undefined };
  }
  let settled = false;
  let release!: () => void;
  const barrier = new Promise<void>((res) => { release = res; });

  let scopeMap = pendingPreCommits.get(scopeKey);
  if (!scopeMap) {
    scopeMap = new Map();
    pendingPreCommits.set(scopeKey, scopeMap);
  }
  for (const key of barrierKeys) {
    let set = scopeMap.get(key);
    if (!set) {
      set = new Set();
      scopeMap.set(key, set);
    }
    set.add(barrier);
  }

  const cleanupBarriers = () => {
    const curScopeMap = pendingPreCommits.get(scopeKey);
    if (curScopeMap) {
      for (const key of barrierKeys) {
        const set = curScopeMap.get(key);
        if (!set) continue;
        set.delete(barrier);
        if (set.size === 0) curScopeMap.delete(key);
      }
      if (curScopeMap.size === 0) pendingPreCommits.delete(scopeKey);
    }
    release();
  };

  return {
    resolveCommitted: (actualWrittenScope) => {
      if (settled) return;
      settled = true;
      updateSnapshot(scopeKey, (prev) => {
        let changed = false;
        const nextInFlight = { ...prev.inFlightByKey };
        for (const [key, entry] of Object.entries(nextInFlight)) {
          if (!entry.isChecked || entry.scope !== actualWrittenScope) continue;
          if (projectedKeys.has(key)) {
            if (entry.committedByConcurrentSaveScope === actualWrittenScope) continue;
            nextInFlight[key] = { ...entry, committedByConcurrentSaveScope: actualWrittenScope };
            changed = true;
          } else if (entry.committedByConcurrentSaveScope === actualWrittenScope) {
            nextInFlight[key] = { ...entry, committedByConcurrentSaveScope: null };
            changed = true;
          }
        }
        return changed ? { ...prev, inFlightByKey: nextInFlight } : prev;
      });
      cleanupBarriers();
    },
    resolveAborted: () => {
      if (settled) return;
      settled = true;
      cleanupBarriers();
    },
  };
}

async function waitForPendingPreCommits(scopeKey: string, taskKey: string): Promise<void> {
  while (true) {
    const set = pendingPreCommits.get(scopeKey)?.get(taskKey);
    if (!set || set.size === 0) return;
    await Promise.all([...set]);
  }
}

/**
 * Apply a completed checked quick-switch onto a local edited pools draft so unrelated
 * unsaved edits on other cards remain intact after silent reload.
 */
export function applyCompletedQuickSwitchToPools(
  pools: SupervisionExecutionPoolsConfig,
  completed: Pick<CompletedQuickSwitchEvent, 'pool' | 'capabilityId' | 'fromModel' | 'toModel' | 'ccPresetId' | 'isChecked' | 'result'>,
): SupervisionExecutionPoolsConfig {
  if (!completed.isChecked) return pools;
  const updated = completed.result?.updatedEntries ?? [];
  const rules: ExecutionPoolModelSwitchRule[] = updated.length > 0
    ? updated.map((entry) => ({
        pool: entry.pool,
        capabilityId: entry.before.capabilityId,
        ...(entry.before.ccPresetId ? { ccPresetId: entry.before.ccPresetId } : {}),
        provider: entry.before.agentType,
        fromModel: entry.before.model,
        toModel: entry.after.model,
      }))
    : [{
        pool: completed.pool,
        capabilityId: completed.capabilityId,
        ...(completed.ccPresetId ? { ccPresetId: completed.ccPresetId } : {}),
        fromModel: completed.fromModel,
        toModel: completed.toModel,
      }];
  const applied = applyExecutionPoolModelSwitches(pools, rules);
  return applied.ok ? applied.nextPools : pools;
}

export function getExecutionPoolQuickSwitchSnapshot(scopeKey: string): ExecutionPoolQuickSwitchScopeSnapshot {
  return getSnapshot(scopeKey);
}

function appendCompletedEvent(
  prev: readonly CompletedQuickSwitchEvent[],
  nextEvent: CompletedQuickSwitchEvent,
): readonly CompletedQuickSwitchEvent[] {
  const combined = [...prev, nextEvent];
  return combined.length > MAX_COMPLETED_EVENTS
    ? combined.slice(combined.length - MAX_COMPLETED_EVENTS)
    : combined;
}

function makeConfigOnlySuccessResult(): ExecutionPoolBatchSwitchApiResult {
  return {
    ok: true,
    dryRun: false,
    configUpdated: true,
    changed: true,
    updatedEntries: [],
    unchangedEntries: [],
    matchedEntries: [],
    sessionResults: [],
  };
}

/**
 * Start a detached, per-task quick-switch request that continues running even if
 * SessionSettingsDialog unmounts or switches to another session.
 */
export function startExecutionPoolQuickSwitch(
  params: StartExecutionPoolQuickSwitchParams,
): StartExecutionPoolQuickSwitchResult {
  const { config } = params;
  const scopeKey = buildExecutionPoolQuickSwitchScopeKey(params.serverId, params.sessionName);
  if (!scopeKey || !config.capabilityId || !params.toModel || params.toModel === config.model) {
    return { started: false, reason: 'invalid_scope' };
  }

  const current = getSnapshot(scopeKey);
  const normalizedSessions = [...new Set((params.sessionNames ?? []).map((n) => n.trim()).filter(Boolean))];
  const existing = findInFlightQuickSwitch(current.inFlightByKey, {
    pool: params.pool,
    capabilityId: config.capabilityId,
    isChecked: params.isChecked,
    sessionNames: normalizedSessions,
  });
  if (existing) {
    return { started: false, reason: 'already_switching' };
  }

  const taskKey = buildQuickSwitchTaskKey(params.pool, config.capabilityId, params.isChecked);
  const targetCapabilityId = buildSupervisionExecutionCapabilityId({
    agentType: config.agentType,
    providerFamily: config.providerFamily,
    runtimeType: config.runtimeType,
    model: params.toModel,
    ...(config.ccPresetId ? { ccPresetId: config.ccPresetId } : {}),
  });

  const inFlightEntry: InFlightQuickSwitch = {
    taskKey,
    pool: params.pool,
    capabilityId: config.capabilityId,
    targetCapabilityId,
    agentType: config.agentType,
    providerFamily: config.providerFamily,
    runtimeType: config.runtimeType,
    fromModel: config.model,
    toModel: params.toModel,
    ...(config.ccPresetId ? { ccPresetId: config.ccPresetId } : {}),
    isChecked: params.isChecked,
    ...(normalizedSessions.length > 0 ? { sessionNames: normalizedSessions } : {}),
    scope: params.scope,
    phase: params.saveDraft ? 'saving_draft' : 'switching',
    committedByConcurrentSaveScope: null,
    startedAt: Date.now(),
  };

  updateSnapshot(scopeKey, (prev) => ({
    ...prev,
    inFlightByKey: {
      ...prev.inFlightByKey,
      [taskKey]: inFlightEntry,
    },
    feedbackByPool: {
      ...prev.feedbackByPool,
      [params.pool]: {
        status: 'switching',
        fromModel: config.model,
        toModel: params.toModel,
      },
    },
  }));

  const startGeneration = quickSwitchGeneration;
  const run = async (): Promise<void> => {
    let effectiveScope = params.scope;
    let draftSaved = false;
    let downgradeReason: string | undefined;

    try {
      if (params.saveDraft) {
        const saved = await params.saveDraft();
        if (quickSwitchGeneration !== startGeneration) return;
        draftSaved = true;
        effectiveScope = saved.effectiveScope;
        if (saved.accountUpdateFailed) {
          downgradeReason = saved.accountUpdateFailureReason ?? 'account_update_downgraded';
        }
        updateSnapshot(scopeKey, (prev) => {
          const live = prev.inFlightByKey[taskKey];
          if (!live) return prev;
          return {
            ...prev,
            inFlightByKey: {
              ...prev.inFlightByKey,
              [taskKey]: { ...live, scope: effectiveScope, phase: 'switching' },
            },
          };
        });
      }

      const baseDirectRule: ExecutionPoolModelSwitchRule = {
        pool: params.pool,
        provider: config.agentType,
        fromModel: config.model,
        ...(config.ccPresetId ? { ccPresetId: config.ccPresetId } : {}),
        toModel: params.toModel,
      };
      const checkedRule: ExecutionPoolModelSwitchRule = {
        ...baseDirectRule,
        capabilityId: config.capabilityId,
      };

      const sendSessionsOnly = () => switchExecutionPoolModels(params.serverId, params.sessionName, {
        switches: [baseDirectRule],
        sessionNames: normalizedSessions,
        sessionsOnly: true,
        switchSessions: true,
        skipBusySessions: true,
        dryRun: false,
        scope: effectiveScope,
      });

      const handleConfirmedPreCommit = async (baseResult?: ExecutionPoolBatchSwitchApiResult): Promise<ExecutionPoolBatchSwitchApiResult> => {
        // Configured-only entries have zero live sessions: `sessionsOnly: true` requires a
        // non-empty sessionNames array and would return 400. Config is already confirmed saved!
        if (normalizedSessions.length === 0) {
          return baseResult
            ? { ...baseResult, configUpdated: true, changed: true }
            : makeConfigOnlySuccessResult();
        }
        const direct = await sendSessionsOnly();
        return baseResult
          ? {
              ...baseResult,
              configUpdated: true,
              changed: true,
              matchedEntries: direct.matchedEntries,
              sessionResults: direct.sessionResults,
              ...(direct.sessionSwitchError ? { sessionSwitchError: direct.sessionSwitchError } : {}),
            }
          : { ...direct, configUpdated: true, changed: true };
      };

      let result: ExecutionPoolBatchSwitchApiResult;
      if (!params.isChecked) {
        result = await sendSessionsOnly();
      } else {
        // Wait ONLY if a concurrent Save PUT that projected THIS exact task is still in-flight.
        await waitForPendingPreCommits(scopeKey, taskKey);
        const committedBeforePost = getSnapshot(scopeKey).inFlightByKey[taskKey]?.committedByConcurrentSaveScope === effectiveScope;
        if (committedBeforePost) {
          result = await handleConfirmedPreCommit();
        } else {
          result = await switchExecutionPoolModels(params.serverId, params.sessionName, {
            switches: [checkedRule],
            switchSessions: true,
            skipBusySessions: true,
            dryRun: false,
            scope: effectiveScope,
          });
          if (
            result.ok
            && !result.configUpdated
            && !result.changed
            && result.matchedEntries.length === 0
          ) {
            await waitForPendingPreCommits(scopeKey, taskKey);
            const committedAfterPost = getSnapshot(scopeKey).inFlightByKey[taskKey]?.committedByConcurrentSaveScope === effectiveScope;
            if (committedAfterPost) {
              result = await handleConfirmedPreCommit(result);
            }
          }
        }
      }

      if (quickSwitchGeneration !== startGeneration) return;
      const liveScopeBeforeComplete = getSnapshot(scopeKey).inFlightByKey[taskKey]?.scope;
      if (liveScopeBeforeComplete) {
        effectiveScope = liveScopeBeforeComplete;
      }
      if (result.accountUpdateFailed) {
        effectiveScope = SUPERVISION_DEFAULTS_SCOPE.DEVICE;
        downgradeReason = result.accountUpdateFailureReason ?? downgradeReason ?? 'account_update_downgraded';
      }

      updateSnapshot(scopeKey, (prev) => {
        const nextInFlight = { ...prev.inFlightByKey };
        delete nextInFlight[taskKey];
        const nextVersion = prev.completedVersion + 1;
        const event: CompletedQuickSwitchEvent = {
          version: nextVersion,
          taskKey,
          pool: params.pool,
          capabilityId: config.capabilityId,
          targetCapabilityId,
          fromModel: config.model,
          toModel: params.toModel,
          ...(config.ccPresetId ? { ccPresetId: config.ccPresetId } : {}),
          isChecked: params.isChecked,
          scope: effectiveScope,
          ok: true,
          draftSaved,
          result,
          ...(downgradeReason ? { accountUpdateFailureReason: downgradeReason } : {}),
        };
        return {
          inFlightByKey: nextInFlight,
          feedbackByPool: {
            ...prev.feedbackByPool,
            [params.pool]: { status: 'success', result, toModel: params.toModel },
          },
          completedVersion: nextVersion,
          completedEvents: appendCompletedEvent(prev.completedEvents, event),
        };
      });
    } catch (err) {
      if (quickSwitchGeneration !== startGeneration) return;
      const message = err instanceof Error ? err.message : String(err);
      updateSnapshot(scopeKey, (prev) => {
        const nextInFlight = { ...prev.inFlightByKey };
        delete nextInFlight[taskKey];
        const nextVersion = prev.completedVersion + 1;
        const event: CompletedQuickSwitchEvent = {
          version: nextVersion,
          taskKey,
          pool: params.pool,
          capabilityId: config.capabilityId,
          targetCapabilityId,
          fromModel: config.model,
          toModel: params.toModel,
          ...(config.ccPresetId ? { ccPresetId: config.ccPresetId } : {}),
          isChecked: params.isChecked,
          scope: effectiveScope,
          ok: false,
          draftSaved,
          ...(downgradeReason ? { accountUpdateFailureReason: downgradeReason } : {}),
        };
        return {
          inFlightByKey: nextInFlight,
          feedbackByPool: {
            ...prev.feedbackByPool,
            [params.pool]: { status: 'error', message },
          },
          completedVersion: nextVersion,
          completedEvents: appendCompletedEvent(prev.completedEvents, event),
        };
      });
    }
  };

  return { started: true, taskKey, promise: run() };
}

export function resetExecutionPoolQuickSwitchStoreForTests(): void {
  quickSwitchGeneration += 1;
  scopeSnapshots.clear();
  scopeListeners.clear();
  pendingPreCommits.clear();
  scopeSaveQueues.clear();
}
