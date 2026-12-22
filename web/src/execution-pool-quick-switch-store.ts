import { useSyncExternalStore } from 'preact/compat';
import {
  applyExecutionPoolModelSwitches,
  type ExecutionPoolModelSwitchRule,
} from '@shared/execution-pool-mcp.js';
import type { SupervisorDefaultsWritableScope } from '@shared/supervision-config.js';
import type {
  SupervisionExecutionPoolKind,
  SupervisionExecutionPoolsConfig,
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
  agentType: string;
  fromModel: string;
  toModel: string;
  ccPresetId?: string;
  isChecked: boolean;
  sessionNames?: readonly string[];
  scope: SupervisorDefaultsWritableScope;
  startedAt: number;
}

export interface CompletedQuickSwitchEvent {
  version: number;
  pool: SupervisionExecutionPoolKind;
  capabilityId: string;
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
  lastCompleted: CompletedQuickSwitchEvent | null;
}

export interface StartExecutionPoolQuickSwitchParams {
  serverId: string;
  sessionName: string;
  pool: SupervisionExecutionPoolKind;
  capabilityId: string;
  agentType: string;
  fromModel: string;
  toModel: string;
  ccPresetId?: string;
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

const EMPTY_SNAPSHOT: ExecutionPoolQuickSwitchScopeSnapshot = Object.freeze({
  inFlightByCapability: Object.freeze({}),
  feedbackByPool: Object.freeze({}),
  completedVersion: 0,
  lastCompleted: null,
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

/**
 * Project in-flight checked quick-switches matching `targetScope` onto a pools config
 * using the canonical shared switch applier so concurrent saves or draft syncs never
 * roll back a background switch to its previous model.
 */
export function projectInFlightQuickSwitchesOntoPools(
  pools: SupervisionExecutionPoolsConfig,
  inFlightByCapability: Readonly<Record<string, InFlightQuickSwitch>>,
  targetScope: SupervisorDefaultsWritableScope,
): SupervisionExecutionPoolsConfig {
  const rules: ExecutionPoolModelSwitchRule[] = [];
  for (const entry of Object.values(inFlightByCapability)) {
    if (!entry.isChecked || entry.scope !== targetScope || entry.fromModel === entry.toModel) continue;
    rules.push({
      pool: entry.pool,
      capabilityId: entry.capabilityId,
      ...(entry.ccPresetId ? { ccPresetId: entry.ccPresetId } : {}),
      provider: entry.agentType,
      fromModel: entry.fromModel,
      toModel: entry.toModel,
    });
  }
  if (rules.length === 0) return pools;
  const applied = applyExecutionPoolModelSwitches(pools, rules);
  return applied.ok ? applied.nextPools : pools;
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

/**
 * Start a detached, per-capability quick-switch request that continues running even if
 * SessionSettingsDialog unmounts or switches to another session.
 */
export function startExecutionPoolQuickSwitch(
  params: StartExecutionPoolQuickSwitchParams,
): StartExecutionPoolQuickSwitchResult {
  const scopeKey = buildExecutionPoolQuickSwitchScopeKey(params.serverId, params.sessionName);
  if (!scopeKey || !params.capabilityId || !params.toModel || params.toModel === params.fromModel) {
    return { started: false, reason: 'invalid_scope' };
  }

  const current = getSnapshot(scopeKey);
  if (current.inFlightByCapability[params.capabilityId]) {
    return { started: false, reason: 'already_switching' };
  }

  const inFlightEntry: InFlightQuickSwitch = {
    pool: params.pool,
    capabilityId: params.capabilityId,
    agentType: params.agentType,
    fromModel: params.fromModel,
    toModel: params.toModel,
    ...(params.ccPresetId ? { ccPresetId: params.ccPresetId } : {}),
    isChecked: params.isChecked,
    ...(params.sessionNames ? { sessionNames: [...params.sessionNames] } : {}),
    scope: params.scope,
    startedAt: Date.now(),
  };

  updateSnapshot(scopeKey, (prev) => ({
    ...prev,
    inFlightByCapability: {
      ...prev.inFlightByCapability,
      [params.capabilityId]: inFlightEntry,
    },
    feedbackByPool: {
      ...prev.feedbackByPool,
      [params.pool]: {
        status: 'switching',
        fromModel: params.fromModel,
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
        // Keep the in-flight record aligned with the actual scope that will receive the switch.
        if (effectiveScope !== inFlightEntry.scope) {
          updateSnapshot(scopeKey, (prev) => {
            const existing = prev.inFlightByCapability[params.capabilityId];
            if (!existing) return prev;
            return {
              ...prev,
              inFlightByCapability: {
                ...prev.inFlightByCapability,
                [params.capabilityId]: { ...existing, scope: effectiveScope },
              },
            };
          });
        }
      }

      const switchRule: ExecutionPoolModelSwitchRule = {
        pool: params.pool,
        ...(params.isChecked ? { capabilityId: params.capabilityId } : {}),
        provider: params.agentType,
        fromModel: params.fromModel,
        ...(params.ccPresetId ? { ccPresetId: params.ccPresetId } : {}),
        toModel: params.toModel,
      };

      const request = params.isChecked
        ? {
            switches: [switchRule],
            switchSessions: true,
            skipBusySessions: true,
            dryRun: false,
            scope: effectiveScope,
          }
        : {
            switches: [switchRule],
            sessionNames: [...(params.sessionNames ?? [])],
            sessionsOnly: true,
            switchSessions: true,
            skipBusySessions: true,
            dryRun: false,
            scope: effectiveScope,
          };

      const result = await switchExecutionPoolModels(params.serverId, params.sessionName, request);
      if (result.accountUpdateFailed) {
        downgradeReason = result.accountUpdateFailureReason ?? downgradeReason ?? 'account_update_downgraded';
      }

      updateSnapshot(scopeKey, (prev) => {
        const nextInFlight = { ...prev.inFlightByCapability };
        delete nextInFlight[params.capabilityId];
        const nextVersion = prev.completedVersion + 1;
        return {
          inFlightByCapability: nextInFlight,
          feedbackByPool: {
            ...prev.feedbackByPool,
            [params.pool]: { status: 'success', result, toModel: params.toModel },
          },
          completedVersion: nextVersion,
          lastCompleted: {
            version: nextVersion,
            pool: params.pool,
            capabilityId: params.capabilityId,
            fromModel: params.fromModel,
            toModel: params.toModel,
            ...(params.ccPresetId ? { ccPresetId: params.ccPresetId } : {}),
            isChecked: params.isChecked,
            scope: effectiveScope,
            ok: true,
            draftSaved,
            result,
            ...(downgradeReason ? { accountUpdateFailureReason: downgradeReason } : {}),
          },
        };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      updateSnapshot(scopeKey, (prev) => {
        const nextInFlight = { ...prev.inFlightByCapability };
        delete nextInFlight[params.capabilityId];
        const nextVersion = prev.completedVersion + 1;
        return {
          inFlightByCapability: nextInFlight,
          feedbackByPool: {
            ...prev.feedbackByPool,
            [params.pool]: { status: 'error', message },
          },
          completedVersion: nextVersion,
          lastCompleted: {
            version: nextVersion,
            pool: params.pool,
            capabilityId: params.capabilityId,
            fromModel: params.fromModel,
            toModel: params.toModel,
            ...(params.ccPresetId ? { ccPresetId: params.ccPresetId } : {}),
            isChecked: params.isChecked,
            scope: effectiveScope,
            ok: false,
            draftSaved,
            ...(downgradeReason ? { accountUpdateFailureReason: downgradeReason } : {}),
          },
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
