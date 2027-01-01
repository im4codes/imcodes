import {
  coerceProviderQuotaMeta,
  pruneExpiredSessionQuotaFields,
  sanitizeProviderQuotaText,
  type ProviderQuotaMeta,
} from '../../../shared/provider-quota.js';
import type { Database } from '../db/client.js';
import {
  updateEntityQuotaUsageLabelOnlyBatch,
  updateSessionsQuotaBatch,
  updateSubSessionsQuotaBatch,
  type CommittedSubSessionTransport,
  type SessionQuotaPersistItem,
} from '../db/queries.js';

export const SESSION_QUOTA_PERSIST_REFRESH_MS = 5 * 60_000;
export const SESSION_QUOTA_EMPTY_SIGNATURE = '||';

export interface CachedSessionQuotaState {
  signature: string;
  updatedAt: number;
  agentType: string | null;
}

export interface ObservedSessionQuotaState {
  key: string;
  agentType: string | null;
  hasExplicitQuotaFields: boolean;
  quotaLabel: string | null;
  quotaUsageLabel: string | null;
  quotaMeta: ProviderQuotaMeta | null;
  signature: string;
  observedAt: number;
  observedSeq: number;
  staleAgentTypeToClear: string | null;
  usageLabelOnly: boolean;
  partialExpiredGuard: boolean;
}

export interface RawSessionQuotaInput {
  key: string;
  agentType?: string | null;
  hasExplicitQuotaFields: boolean;
  hasExplicitWindowFields?: boolean;
  hasExplicitUsageLabelField?: boolean;
  rawQuotaLabel: unknown;
  rawQuotaUsageLabel: unknown;
  rawQuotaMeta: unknown;
  rawQuotaPruned?: boolean;
}

export interface PendingUsageLabelEntry {
  agentType: string | null;
  value: string | null;
  seq: number;
}

export interface PendingSessionQuotaWrite extends SessionQuotaPersistItem {
  signature: string;
  observedSeq: number;
  agentType: string | null;
  staleAgentTypeToClear: string | null;
}

export function normalizeQuotaAgentType(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function buildRawSessionQuotaInput(
  key: string,
  agentType: string | null,
  row: Record<string, unknown>,
): RawSessionQuotaInput {
  return {
    key,
    agentType,
    hasExplicitQuotaFields: 'quotaLabel' in row || 'quotaUsageLabel' in row || 'quotaMeta' in row,
    hasExplicitWindowFields: 'quotaLabel' in row || 'quotaMeta' in row,
    hasExplicitUsageLabelField: 'quotaUsageLabel' in row,
    rawQuotaLabel: row.quotaLabel,
    rawQuotaUsageLabel: row.quotaUsageLabel,
    rawQuotaMeta: row.quotaMeta,
    rawQuotaPruned: row.quotaPruned === true,
  };
}

export function observeSessionQuotaInputs(
  inputs: readonly RawSessionQuotaInput[],
  latestMap: Map<string, ObservedSessionQuotaState>,
  persistedMap: ReadonlyMap<string, CachedSessionQuotaState>,
  nowMs: number,
  nextSeq: () => number,
  trackOldProviderClear = false,
  pendingUsageLabelMap?: Map<string, PendingUsageLabelEntry>,
): string[] {
  const dirtyKeys: string[] = [];
  for (const input of inputs) {
    if (!input.key) continue;
    const prevObserved = latestMap.get(input.key);
    const prevPersisted = persistedMap.get(input.key);
    const nextAgentType = normalizeQuotaAgentType(input.agentType);
    const knownPrevAgentType = prevObserved?.agentType ?? prevPersisted?.agentType ?? null;
    const agentTypeChanged = Boolean(knownPrevAgentType && nextAgentType && knownPrevAgentType !== nextAgentType);

    if (!input.hasExplicitQuotaFields && !agentTypeChanged) {
      // Partial / legacy message omitting all quota fields and keeping the same provider:
      // never clear existing DB quota or clobber previously observed quota state.
      continue;
    }

    const rawQuotaLabel = input.hasExplicitQuotaFields ? (sanitizeProviderQuotaText(input.rawQuotaLabel) ?? null) : null;
    const rawQuotaUsageLabel = input.hasExplicitQuotaFields ? (sanitizeProviderQuotaText(input.rawQuotaUsageLabel) ?? null) : null;
    const rawQuotaMeta = input.hasExplicitQuotaFields ? (coerceProviderQuotaMeta(input.rawQuotaMeta) ?? null) : null;
    const pruned = input.hasExplicitQuotaFields
      ? pruneExpiredSessionQuotaFields({ quotaLabel: rawQuotaLabel, quotaUsageLabel: rawQuotaUsageLabel, quotaMeta: rawQuotaMeta }, nowMs)
      : null;
    if (pruned?.allExpired && !pruned.quotaUsageLabel && !agentTypeChanged) {
      // Never stamp NOW onto an expired snapshot or overwrite a fresher active DB row.
      continue;
    }
    const hasWindowFields = input.hasExplicitWindowFields ?? input.hasExplicitQuotaFields;
    const hasUsageLabelOnlyShape = Boolean(input.hasExplicitUsageLabelField && !hasWindowFields);
    const usageLabelOnly = Boolean(
      !agentTypeChanged
      && (
        (pruned?.allExpired && pruned.quotaUsageLabel)
        || hasUsageLabelOnlyShape
      ),
    );
    const partialExpiredGuard = Boolean(pruned && !pruned.allExpired && (pruned.hadExpiredWindows || input.rawQuotaPruned === true) && !agentTypeChanged);
    if (usageLabelOnly && pendingUsageLabelMap) {
      // Queue independent usage-label updates separately so they never clobber
      // a valid window observation waiting to flush in `latestMap`.
      pendingUsageLabelMap.set(input.key, {
        agentType: nextAgentType ?? knownPrevAgentType,
        value: pruned ? pruned.quotaUsageLabel : rawQuotaUsageLabel,
        seq: nextSeq(),
      });
      dirtyKeys.push(input.key);
      continue;
    }
    if (pendingUsageLabelMap && (agentTypeChanged || input.hasExplicitUsageLabelField)) {
      // A provider switch or newer frame carrying an explicit usage label supersedes any older queued usage-label-only update.
      pendingUsageLabelMap.delete(input.key);
    }
    const quotaLabel = pruned ? pruned.quotaLabel : null;
    const quotaUsageLabel = pruned ? pruned.quotaUsageLabel : null;
    const quotaMeta = pruned ? pruned.quotaMeta : null;
    const signature = `${usageLabelOnly ? 'u:' : partialExpiredGuard ? 'p:' : ''}${quotaLabel ?? ''}|${quotaUsageLabel ?? ''}|${quotaMeta ? JSON.stringify(quotaMeta) : ''}`;
    const staleAgentTypeToClear = !trackOldProviderClear
      ? null
      : (agentTypeChanged
          ? knownPrevAgentType
          : (prevObserved?.staleAgentTypeToClear && prevObserved.staleAgentTypeToClear !== (nextAgentType ?? knownPrevAgentType)
              ? prevObserved.staleAgentTypeToClear
              : null));

    const sameAsObserved = prevObserved
      && !agentTypeChanged
      && prevObserved.signature === signature
      && prevObserved.hasExplicitQuotaFields === input.hasExplicitQuotaFields
      && (
        signature === SESSION_QUOTA_EMPTY_SIGNATURE
        || (nowMs - prevObserved.observedAt) < SESSION_QUOTA_PERSIST_REFRESH_MS
      );
    const alreadyPersisted = prevPersisted
      && !agentTypeChanged
      && (!nextAgentType || !prevPersisted.agentType || prevPersisted.agentType === nextAgentType)
      && prevPersisted.signature === signature
      && (
        signature === SESSION_QUOTA_EMPTY_SIGNATURE
        || (nowMs - prevPersisted.updatedAt) < SESSION_QUOTA_PERSIST_REFRESH_MS
      );

    if (sameAsObserved && alreadyPersisted) continue;

    if (!sameAsObserved || !prevObserved || !alreadyPersisted) {
      const observedAt = Math.max(
        nowMs,
        (prevObserved?.observedAt ?? 0) + 1,
        (prevPersisted?.updatedAt ?? 0) + 1,
      );
      latestMap.set(input.key, {
        key: input.key,
        agentType: nextAgentType ?? knownPrevAgentType,
        hasExplicitQuotaFields: true,
        quotaLabel,
        quotaUsageLabel,
        quotaMeta,
        signature,
        observedAt,
        observedSeq: nextSeq(),
        staleAgentTypeToClear,
        usageLabelOnly,
        partialExpiredGuard,
      });
    }
    dirtyKeys.push(input.key);
  }
  return dirtyKeys;
}

export function collectPendingSessionQuotaWrites(
  keys: readonly string[],
  latestMap: ReadonlyMap<string, ObservedSessionQuotaState>,
  persistedMap: ReadonlyMap<string, CachedSessionQuotaState>,
): PendingSessionQuotaWrite[] {
  const pending: PendingSessionQuotaWrite[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const latest = latestMap.get(key);
    if (!latest) continue;
    const prevPersisted = persistedMap.get(key);
    const agentTypeChanged = Boolean(prevPersisted?.agentType && latest.agentType && prevPersisted.agentType !== latest.agentType);
    if (
      prevPersisted
      && !agentTypeChanged
      && !latest.staleAgentTypeToClear
      && prevPersisted.signature === latest.signature
      && (latest.signature === SESSION_QUOTA_EMPTY_SIGNATURE || (latest.observedAt - prevPersisted.updatedAt) < SESSION_QUOTA_PERSIST_REFRESH_MS)
    ) {
      continue;
    }
    pending.push({
      key,
      quotaLabel: latest.quotaLabel,
      quotaUsageLabel: latest.quotaUsageLabel,
      quotaMeta: latest.quotaMeta,
      quotaUpdatedAt: latest.usageLabelOnly
        ? (prevPersisted?.updatedAt ?? 0)
        : Math.max(latest.observedAt, (prevPersisted?.updatedAt ?? 0) + 1),
      expectedAgentType: latest.agentType,
      expectedSwitchVersion: null,
      usageLabelOnly: latest.usageLabelOnly,
      partialExpiredGuard: latest.partialExpiredGuard,
      signature: latest.signature,
      observedSeq: latest.observedSeq,
      agentType: latest.agentType,
      staleAgentTypeToClear: latest.staleAgentTypeToClear,
    });
  }
  return pending;
}

export async function flushPendingUsageLabels(
  db: Database,
  table: 'sessions' | 'sub_sessions',
  serverId: string,
  keys: readonly string[],
  pendingMap: Map<string, PendingUsageLabelEntry>,
  resolvedTypesByKey?: ReadonlyMap<string, string>,
): Promise<void> {
  const usageItems: SessionQuotaPersistItem[] = [];
  const flushedUsageSeqs = new Map<string, number>();
  for (const key of keys) {
    const pending = pendingMap.get(key);
    if (!pending) continue;
    flushedUsageSeqs.set(key, pending.seq);
    usageItems.push({
      key,
      quotaLabel: null,
      quotaUsageLabel: pending.value,
      quotaMeta: null,
      quotaUpdatedAt: 0,
      expectedAgentType: resolvedTypesByKey?.get(key) ?? pending.agentType,
      usageLabelOnly: true,
    });
  }
  if (usageItems.length === 0) return;
  await updateEntityQuotaUsageLabelOnlyBatch(db, table, serverId, usageItems);
  for (const [key, seq] of flushedUsageSeqs) {
    if (pendingMap.get(key)?.seq === seq) {
      pendingMap.delete(key);
    }
  }
}

export interface SessionQuotaSyncState {
  persistedMain: Map<string, CachedSessionQuotaState>;
  latestMain: Map<string, ObservedSessionQuotaState>;
  persistedSub: Map<string, CachedSessionQuotaState>;
  latestSub: Map<string, ObservedSessionQuotaState>;
  pendingMainUsageLabel: Map<string, PendingUsageLabelEntry>;
  pendingSubUsageLabel: Map<string, PendingUsageLabelEntry>;
  pendingSubSwitchVersion: Map<string, { agentType: string; switchVersion: number }>;
  observeSeq: number;
}

export function createSessionQuotaSyncState(): SessionQuotaSyncState {
  return {
    persistedMain: new Map(),
    latestMain: new Map(),
    persistedSub: new Map(),
    latestSub: new Map(),
    pendingMainUsageLabel: new Map(),
    pendingSubUsageLabel: new Map(),
    pendingSubSwitchVersion: new Map(),
    observeSeq: 0,
  };
}

export function resetSessionQuotaSyncState(state: SessionQuotaSyncState): void {
  state.persistedMain.clear();
  state.latestMain.clear();
  state.persistedSub.clear();
  state.latestSub.clear();
  state.pendingMainUsageLabel.clear();
  state.pendingSubUsageLabel.clear();
  state.pendingSubSwitchVersion.clear();
}

export function deleteMainSessionQuotaState(state: SessionQuotaSyncState, name: string): void {
  state.persistedMain.delete(name);
  state.latestMain.delete(name);
  state.pendingMainUsageLabel.delete(name);
}

export function deleteSubSessionQuotaState(state: SessionQuotaSyncState, id: string): void {
  state.persistedSub.delete(id);
  state.latestSub.delete(id);
  state.pendingSubUsageLabel.delete(id);
  state.pendingSubSwitchVersion.delete(id);
}

export async function flushMainSessionsQuotaBatch(
  db: Database,
  serverId: string,
  state: SessionQuotaSyncState,
  dirtyKeys: readonly string[],
): Promise<void> {
  const toPersist = collectPendingSessionQuotaWrites(dirtyKeys, state.latestMain, state.persistedMain);
  if (toPersist.length > 0) {
    const oldProviderClears: SessionQuotaPersistItem[] = [];
    for (const item of toPersist) {
      if (item.staleAgentTypeToClear) {
        oldProviderClears.push({
          key: item.key,
          quotaLabel: null,
          quotaUsageLabel: null,
          quotaMeta: null,
          quotaUpdatedAt: item.quotaUpdatedAt,
          expectedAgentType: item.staleAgentTypeToClear,
        });
      }
    }
    if (oldProviderClears.length > 0) {
      await updateSessionsQuotaBatch(db, serverId, oldProviderClears);
      for (const clr of oldProviderClears) {
        state.persistedMain.delete(clr.key);
        const latest = state.latestMain.get(clr.key);
        if (latest && latest.staleAgentTypeToClear === clr.expectedAgentType) {
          latest.staleAgentTypeToClear = null;
        }
      }
    }
    const committedWatermarks = new Map<string, number>();
    const committed = await updateSessionsQuotaBatch(db, serverId, toPersist, committedWatermarks);
    for (const item of toPersist) {
      if (item.usageLabelOnly) continue;
      if (committed === null || committed.has(item.key)) {
        state.persistedMain.set(item.key, {
          signature: item.signature,
          updatedAt: committedWatermarks.get(item.key) ?? item.quotaUpdatedAt,
          agentType: item.agentType,
        });
      }
    }
  }
  await flushPendingUsageLabels(db, 'sessions', serverId, dirtyKeys, state.pendingMainUsageLabel);
}

export async function flushSubSessionsQuotaBatch(
  db: Database,
  serverId: string,
  state: SessionQuotaSyncState,
  dirtyKeys: readonly string[],
  resolvedTypesByKey?: ReadonlyMap<string, string>,
  confirmedByKey?: ReadonlyMap<string, CommittedSubSessionTransport>,
): Promise<void> {
  if (confirmedByKey) {
    for (const [key, confirmed] of confirmedByKey) {
      if (confirmed.switchedOrReopened && confirmed.quotaEmpty && confirmed.quotaUpdatedAt != null) {
        const epochType = resolvedTypesByKey?.get(key) ?? state.latestSub.get(key)?.agentType ?? null;
        if (epochType) {
          state.pendingSubSwitchVersion.set(key, {
            agentType: epochType,
            switchVersion: confirmed.quotaUpdatedAt,
          });
        }
      }
    }
  }
  if (dirtyKeys.length === 0) return;
  const toPersist = collectPendingSessionQuotaWrites(dirtyKeys, state.latestSub, state.persistedSub);
  const sqlItems: PendingSessionQuotaWrite[] = [];
  for (const item of toPersist) {
    const resolvedType = resolvedTypesByKey?.get(item.key);
    if (resolvedType) {
      item.expectedAgentType = resolvedType;
      item.agentType = resolvedType;
    }
    const pendingSwitch = state.pendingSubSwitchVersion.get(item.key);
    if (pendingSwitch) {
      if (item.agentType && pendingSwitch.agentType !== item.agentType) {
        state.pendingSubSwitchVersion.delete(item.key);
      } else {
        item.expectedSwitchVersion = pendingSwitch.switchVersion;
      }
    }
    sqlItems.push(item);
  }
  if (sqlItems.length > 0) {
    const committedWatermarks = new Map<string, number>();
    const committed = await updateSubSessionsQuotaBatch(db, serverId, sqlItems, committedWatermarks);
    for (const item of sqlItems) {
      if (item.usageLabelOnly) continue;
      if (committed === null || committed.has(item.key)) {
        const fallbackUpdatedAt = item.expectedSwitchVersion != null
          ? Math.max(item.quotaUpdatedAt, item.expectedSwitchVersion + 1)
          : item.quotaUpdatedAt;
        state.persistedSub.set(item.key, {
          signature: item.signature,
          updatedAt: committedWatermarks.get(item.key) ?? fallbackUpdatedAt,
          agentType: item.agentType,
        });
        state.pendingSubSwitchVersion.delete(item.key);
      } else if (item.expectedSwitchVersion != null) {
        state.pendingSubSwitchVersion.delete(item.key);
      }
    }
  }
  await flushPendingUsageLabels(db, 'sub_sessions', serverId, dirtyKeys, state.pendingSubUsageLabel, resolvedTypesByKey);
}
