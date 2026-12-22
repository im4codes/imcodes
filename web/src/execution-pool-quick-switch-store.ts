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
  configPreCommittedByConcurrentSave: boolean;
  startedAt: number;
}

export interface CompletedQuickSwitchEvent {
  version: number;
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
  inFlightByCapability: Readonly<Record<string, InFlightQuickSwitch>>;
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
  reason?: 'already_switching' | 'invalid_scope';
  promise?: Promise<void>;
}

const MAX_COMPLETED_EVENTS = 50;

const EMPTY_SNAPSHOT: ExecutionPoolQuickSwitchScopeSnapshot = Object.freeze({
  inFlightByCapability: Object.freeze({}),
  feedbackByPool: Object.freeze({}),
  completedVersion: 0,
  completedEvents: Object.freeze([]),
});

const scopeSnapshots = new Map<string, ExecutionPoolQuickSwitchScopeSnapshot>();
const scopeListeners = new Map<string, Set<() => void>>();

export function buildExecutionPoolQuickSwitchScopeKey(serverId: string, sessionName: string): string {
  const s = serverId.trim();
  const n = sessionName.trim();
  return s && n ? `${s}\0${n}` : '';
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
 * commits config while daemon is still switching live sessions). Unrelated sibling cards
 * that already happen to share the target model are excluded via session/pool matching.
 */
export function findInFlightQuickSwitch(
  inFlightByCapability: Readonly<Record<string, InFlightQuickSwitch>>,
  target: {
    pool: SupervisionExecutionPoolKind;
    capabilityId: string;
    isChecked: boolean;
    sessionNames?: readonly string[];
  },
): InFlightQuickSwitch | null {
  const entries = Object.values(inFlightByCapability);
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
    // 3. Target capability match after server config updated to the new model/ID
    // while daemon is still finishing the live session switch.
    if (entry.targetCapabilityId === target.capabilityId && entry.pool === target.pool && entry.isChecked === target.isChecked) {
      const hasEntrySessions = Boolean(entry.sessionNames && entry.sessionNames.length > 0);
      const hasTargetSessions = Boolean(target.sessionNames && target.sessionNames.length > 0);
      if (hasEntrySessions && hasTargetSessions) {
        if (sessionsOverlap(entry.sessionNames, target.sessionNames)) return entry;
      } else if (entry.isChecked && !hasTargetSessions) {
        // After server commits the new target capabilityId before daemon finishes switching
        // live sessions, the target row renders as configured-only without sessionNames.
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
 * using the canonical shared switch applier so concurrent saves never roll back a
 * background switch to its previous model. Callers saving a card's own pre-flight draft
 * MUST pass `excludeCapabilityId` so its source entry remains intact for the POST.
 */
export function projectInFlightQuickSwitchesOntoPools(
  pools: SupervisionExecutionPoolsConfig,
  inFlightByCapability: Readonly<Record<string, InFlightQuickSwitch>>,
  targetScope: SupervisorDefaultsWritableScope,
  options?: { excludeCapabilityId?: string },
): { nextPools: SupervisionExecutionPoolsConfig; projectedCapabilityIds: string[] } {
  const rules: ExecutionPoolModelSwitchRule[] = [];
  const projectedCapabilityIds: string[] = [];
  for (const entry of Object.values(inFlightByCapability)) {
    if (!entry.isChecked || entry.scope !== targetScope || entry.fromModel === entry.toModel) continue;
    if (options?.excludeCapabilityId && entry.capabilityId === options.excludeCapabilityId) continue;
    rules.push({
      pool: entry.pool,
      capabilityId: entry.capabilityId,
      ...(entry.ccPresetId ? { ccPresetId: entry.ccPresetId } : {}),
      provider: entry.agentType,
      fromModel: entry.fromModel,
      toModel: entry.toModel,
    });
    projectedCapabilityIds.push(entry.capabilityId);
  }
  if (rules.length === 0) return { nextPools: pools, projectedCapabilityIds };
  const applied = applyExecutionPoolModelSwitches(pools, rules);
  return applied.ok
    ? { nextPools: applied.nextPools, projectedCapabilityIds }
    : { nextPools: pools, projectedCapabilityIds: [] };
}

/**
 * Mark projected in-flight switches as having been pre-committed to DB by a concurrent
 * Save PUT so their own switch POST knows to fall back to `sessionsOnly: true` instead
 * of becoming a no-op (`changed: false, matchedEntries: []`).
 */
export function markInFlightQuickSwitchesPreCommitted(
  scopeKey: string,
  capabilityIds: readonly string[],
): () => void {
  if (!scopeKey || capabilityIds.length === 0) return () => undefined;
  const idSet = new Set(capabilityIds);
  const changedIds: string[] = [];
  updateSnapshot(scopeKey, (prev) => {
    let changed = false;
    const nextInFlight = { ...prev.inFlightByCapability };
    for (const id of idSet) {
      const entry = nextInFlight[id];
      if (!entry || entry.configPreCommittedByConcurrentSave) continue;
      nextInFlight[id] = { ...entry, configPreCommittedByConcurrentSave: true };
      changedIds.push(id);
      changed = true;
    }
    return changed ? { ...prev, inFlightByCapability: nextInFlight } : prev;
  });
  return () => {
    if (changedIds.length === 0) return;
    updateSnapshot(scopeKey, (prev) => {
      let changed = false;
      const nextInFlight = { ...prev.inFlightByCapability };
      for (const id of changedIds) {
        const entry = nextInFlight[id];
        if (!entry || !entry.configPreCommittedByConcurrentSave) continue;
        nextInFlight[id] = { ...entry, configPreCommittedByConcurrentSave: false };
        changed = true;
      }
      return changed ? { ...prev, inFlightByCapability: nextInFlight } : prev;
    });
  };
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

/**
 * Start a detached, per-capability quick-switch request that continues running even if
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
  const existing = findInFlightQuickSwitch(current.inFlightByCapability, {
    pool: params.pool,
    capabilityId: config.capabilityId,
    isChecked: params.isChecked,
    sessionNames: normalizedSessions,
  });
  if (existing) {
    return { started: false, reason: 'already_switching' };
  }

  const targetCapabilityId = buildSupervisionExecutionCapabilityId({
    agentType: config.agentType,
    providerFamily: config.providerFamily,
    runtimeType: config.runtimeType,
    model: params.toModel,
    ...(config.ccPresetId ? { ccPresetId: config.ccPresetId } : {}),
  });

  const inFlightEntry: InFlightQuickSwitch = {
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
    configPreCommittedByConcurrentSave: false,
    startedAt: Date.now(),
  };

  updateSnapshot(scopeKey, (prev) => ({
    ...prev,
    inFlightByCapability: {
      ...prev.inFlightByCapability,
      [config.capabilityId]: inFlightEntry,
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

  const run = async (): Promise<void> => {
    let effectiveScope = params.scope;
    let draftSaved = false;
    let downgradeReason: string | undefined;

    try {
      if (params.saveDraft) {
        const saved = await params.saveDraft();
        draftSaved = true;
        effectiveScope = saved.effectiveScope;
        if (saved.accountUpdateFailed) {
          downgradeReason = saved.accountUpdateFailureReason ?? 'account_update_downgraded';
        }
        updateSnapshot(scopeKey, (prev) => {
          const live = prev.inFlightByCapability[config.capabilityId];
          if (!live) return prev;
          return {
            ...prev,
            inFlightByCapability: {
              ...prev.inFlightByCapability,
              [config.capabilityId]: { ...live, scope: effectiveScope, phase: 'switching' },
            },
          };
        });
      }

      const preCommittedBeforePost = Boolean(
        getSnapshot(scopeKey).inFlightByCapability[config.capabilityId]?.configPreCommittedByConcurrentSave,
      );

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
        ...(normalizedSessions.length > 0 ? { sessionNames: normalizedSessions } : {}),
        sessionsOnly: true,
        switchSessions: true,
        skipBusySessions: true,
        dryRun: false,
        scope: effectiveScope,
      });

      let result: ExecutionPoolBatchSwitchApiResult;
      if (!params.isChecked) {
        result = await sendSessionsOnly();
      } else if (preCommittedBeforePost) {
        // A concurrent Save PUT already committed this card's target model to the DB.
        // Switch the live sub-sessions directly via sessionsOnly so the daemon is notified.
        const direct = await sendSessionsOnly();
        result = { ...direct, configUpdated: true, changed: true };
      } else {
        result = await switchExecutionPoolModels(params.serverId, params.sessionName, {
          switches: [checkedRule],
          switchSessions: true,
          skipBusySessions: true,
          dryRun: false,
          scope: effectiveScope,
        });
        const preCommittedDuringPost = Boolean(
          getSnapshot(scopeKey).inFlightByCapability[config.capabilityId]?.configPreCommittedByConcurrentSave,
        );
        if (
          result.ok
          && !result.configUpdated
          && !result.changed
          && result.matchedEntries.length === 0
          && preCommittedDuringPost
        ) {
          // Concurrent Save PUT beat our POST to the DB transaction; follow up with
          // sessionsOnly so the live sub-sessions are actually switched.
          const direct = await sendSessionsOnly();
          result = {
            ...result,
            configUpdated: true,
            changed: true,
            matchedEntries: direct.matchedEntries,
            sessionResults: direct.sessionResults,
            ...(direct.sessionSwitchError ? { sessionSwitchError: direct.sessionSwitchError } : {}),
          };
        }
      }

      if (result.accountUpdateFailed) {
        // Server itself downgraded account -> device; record actual written scope!
        effectiveScope = SUPERVISION_DEFAULTS_SCOPE.DEVICE;
        downgradeReason = result.accountUpdateFailureReason ?? downgradeReason ?? 'account_update_downgraded';
      }

      updateSnapshot(scopeKey, (prev) => {
        const nextInFlight = { ...prev.inFlightByCapability };
        delete nextInFlight[config.capabilityId];
        const nextVersion = prev.completedVersion + 1;
        const event: CompletedQuickSwitchEvent = {
          version: nextVersion,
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
          inFlightByCapability: nextInFlight,
          feedbackByPool: {
            ...prev.feedbackByPool,
            [params.pool]: { status: 'success', result, toModel: params.toModel },
          },
          completedVersion: nextVersion,
          completedEvents: appendCompletedEvent(prev.completedEvents, event),
        };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      updateSnapshot(scopeKey, (prev) => {
        const nextInFlight = { ...prev.inFlightByCapability };
        delete nextInFlight[config.capabilityId];
        const nextVersion = prev.completedVersion + 1;
        const event: CompletedQuickSwitchEvent = {
          version: nextVersion,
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
          inFlightByCapability: nextInFlight,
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

  return { started: true, promise: run() };
}

export function resetExecutionPoolQuickSwitchStoreForTests(): void {
  scopeSnapshots.clear();
  scopeListeners.clear();
}
