import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { buildPaneSessionKey } from '../aggregate-ws-pool.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import { doesTimelineEventMatchSessionInstance } from '../session-state-updates.js';
import { registerTimelineAccountCleanup } from '../timeline-account-cleanup.js';
import { mergeUsageUpdate, type UsageData } from '../usage-data.js';
import type { TimelineEvent } from '../ws-client.js';

export const SESSION_USAGE_NOTIFY_THROTTLE_MS = 200;

export interface SessionUsageScope {
  sessionName: string;
  serverId?: string | null;
  externalRelayOrigin?: string | null;
}

export interface SessionUsageInstanceIdentity {
  sessionInstanceId?: string | null;
  runtimeEpoch?: string | number | null;
}

export type SessionUsageSource = 'live' | 'history';

export interface SessionUsageSnapshot {
  usage: UsageData;
  source: SessionUsageSource;
  instanceKey: string;
  sessionInstanceId: string | null;
  runtimeEpoch: string | null;
  lastEventTs: number;
  updatedAt: number;
}

interface StoredSessionUsageEntry extends SessionUsageSnapshot {
  lastNotifiedAt: number;
  pendingTimer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
}

const entriesByKey = new Map<string, StoredSessionUsageEntry>();
const listenersByKey = new Map<string, Set<() => void>>();

function normalizeInstanceToken(value: string | number | null | undefined): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function normalizeIdentity(identity?: SessionUsageInstanceIdentity | null): {
  sessionInstanceId: string | null;
  runtimeEpoch: string | null;
  instanceKey: string;
} {
  const sessionInstanceId = normalizeInstanceToken(identity?.sessionInstanceId);
  const runtimeEpoch = normalizeInstanceToken(identity?.runtimeEpoch);
  const instanceKey = sessionInstanceId || runtimeEpoch
    ? `${sessionInstanceId ?? ''}\0${runtimeEpoch ?? ''}`
    : '';
  return { sessionInstanceId, runtimeEpoch, instanceKey };
}

function hasInstanceConflict(
  a: { sessionInstanceId: string | null; runtimeEpoch: string | null },
  b: { sessionInstanceId: string | null; runtimeEpoch: string | null },
): boolean {
  if (a.sessionInstanceId && b.sessionInstanceId && a.sessionInstanceId !== b.sessionInstanceId) {
    return true;
  }
  if (a.runtimeEpoch && b.runtimeEpoch && a.runtimeEpoch !== b.runtimeEpoch) {
    return true;
  }
  return false;
}

export function buildSessionUsageKey(scope: SessionUsageScope): string {
  const relayOrigin = scope.externalRelayOrigin ? normalizeRelayOrigin(scope.externalRelayOrigin) : null;
  return buildPaneSessionKey(scope.serverId ?? null, scope.sessionName, relayOrigin);
}

export function sameUsageData(a: UsageData | null | undefined, b: UsageData | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.inputTokens === b.inputTokens
    && a.cacheTokens === b.cacheTokens
    && a.contextWindow === b.contextWindow
    && a.contextWindowSource === b.contextWindowSource
    && a.model === b.model
    && a.codexStatus?.capturedAt === b.codexStatus?.capturedAt;
}

export function hasNonZeroUsageData(usage: UsageData | null | undefined): boolean {
  if (!usage) return false;
  return usage.inputTokens > 0
    || usage.cacheTokens > 0
    || usage.contextWindow > 0
    || Boolean(usage.model)
    || Boolean(usage.codexStatus);
}

function hasNonZeroTokens(usage: UsageData | null | undefined): boolean {
  if (!usage) return false;
  return (usage.inputTokens + usage.cacheTokens) > 0;
}

function notifyKeyListeners(key: string): void {
  const entry = entriesByKey.get(key);
  if (entry) {
    if (entry.pendingTimer !== null) {
      clearTimeout(entry.pendingTimer);
      entry.pendingTimer = null;
    }
    entry.dirty = false;
    entry.lastNotifiedAt = Date.now();
  }
  const set = listenersByKey.get(key);
  if (!set || set.size === 0) return;
  for (const listener of [...set]) {
    listener();
  }
}

function scheduleKeyNotification(key: string, entry: StoredSessionUsageEntry, immediate: boolean): void {
  if (immediate) {
    notifyKeyListeners(key);
    return;
  }
  const now = Date.now();
  const elapsed = now - entry.lastNotifiedAt;
  if (entry.pendingTimer === null && elapsed >= SESSION_USAGE_NOTIFY_THROTTLE_MS) {
    notifyKeyListeners(key);
    return;
  }
  entry.dirty = true;
  if (entry.pendingTimer !== null) return;
  const delay = Math.max(0, SESSION_USAGE_NOTIFY_THROTTLE_MS - elapsed);
  entry.pendingTimer = setTimeout(() => {
    const current = entriesByKey.get(key);
    if (!current) return;
    current.pendingTimer = null;
    if (current.dirty) {
      notifyKeyListeners(key);
    }
  }, delay);
}

function toSnapshot(entry: StoredSessionUsageEntry): SessionUsageSnapshot {
  return {
    usage: entry.usage,
    source: entry.source,
    instanceKey: entry.instanceKey,
    sessionInstanceId: entry.sessionInstanceId,
    runtimeEpoch: entry.runtimeEpoch,
    lastEventTs: entry.lastEventTs,
    updatedAt: entry.updatedAt,
  };
}

function cancelEntryTimer(entry: StoredSessionUsageEntry | undefined): void {
  if (!entry || entry.pendingTimer === null) return;
  clearTimeout(entry.pendingTimer);
  entry.pendingTimer = null;
}

function extractEventIdentity(event: TimelineEvent, sessionTarget?: SessionUsageInstanceIdentity | null): {
  sessionInstanceId: string | null;
  runtimeEpoch: string | null;
  instanceKey: string;
} {
  const payload = event.payload as Record<string, unknown> | undefined;
  const eventSessionInstanceId = normalizeInstanceToken(
    (event as { sessionInstanceId?: string | null }).sessionInstanceId
    ?? (typeof payload?.sessionInstanceId === 'string' ? payload.sessionInstanceId : null),
  );
  const eventRuntimeEpoch = normalizeInstanceToken(
    (event as { runtimeEpoch?: string | number | null }).runtimeEpoch
    ?? (typeof payload?.runtimeEpoch === 'string' || typeof payload?.runtimeEpoch === 'number' ? payload.runtimeEpoch : null),
  );
  const targetId = normalizeInstanceToken(sessionTarget?.sessionInstanceId);
  const targetEpoch = normalizeInstanceToken(sessionTarget?.runtimeEpoch);
  return normalizeIdentity({
    sessionInstanceId: targetId ?? eventSessionInstanceId,
    runtimeEpoch: targetEpoch ?? eventRuntimeEpoch,
  });
}

/**
 * Ingest a live `usage.update` event into the fine-grained store without adding
 * it to rendered `timelineEvents`. Respects instance fencing, `mergeUsageUpdate`
 * plausibility checks, structural equality short-circuiting, and 200ms throttling
 * (with immediate flush on first non-zero token snapshot, terminal frames, and
 * session-instance resets).
 */
export function ingestSessionUsageEvent(
  scope: SessionUsageScope,
  event: TimelineEvent,
  sessionTarget?: SessionUsageInstanceIdentity | null,
): void {
  if (event.type !== 'usage.update' || !scope.sessionName) return;
  if (sessionTarget && !doesTimelineEventMatchSessionInstance(event, {
    sessionInstanceId: sessionTarget.sessionInstanceId ?? undefined,
    runtimeEpoch: sessionTarget.runtimeEpoch != null ? String(sessionTarget.runtimeEpoch) : undefined,
  })) {
    return;
  }
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const key = buildSessionUsageKey(scope);
  const incomingIdentity = extractEventIdentity(event, sessionTarget);
  const existing = entriesByKey.get(key);
  const instanceReset = Boolean(existing && hasInstanceConflict(existing, incomingIdentity));
  const previousUsage = instanceReset ? undefined : existing?.usage;
  const merged = mergeUsageUpdate(previousUsage, payload);
  if (!merged || !hasNonZeroUsageData(merged)) {
    if (instanceReset && existing) {
      cancelEntryTimer(existing);
      entriesByKey.delete(key);
      notifyKeyListeners(key);
    }
    return;
  }

  const eventTs = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : Date.now();
  const nextInstanceId = instanceReset
    ? incomingIdentity.sessionInstanceId
    : (incomingIdentity.sessionInstanceId ?? existing?.sessionInstanceId ?? null);
  const nextRuntimeEpoch = instanceReset
    ? incomingIdentity.runtimeEpoch
    : (incomingIdentity.runtimeEpoch ?? existing?.runtimeEpoch ?? null);
  const nextIdentity = normalizeIdentity({ sessionInstanceId: nextInstanceId, runtimeEpoch: nextRuntimeEpoch });
  const usageChanged = instanceReset || !sameUsageData(existing?.usage, merged);
  const hadTokens = !instanceReset && hasNonZeroTokens(existing?.usage);
  const nowHasTokens = hasNonZeroTokens(merged);
  const isTerminal = payload.streaming === false;

  if (existing && !instanceReset) {
    existing.usage = merged;
    existing.source = 'live';
    existing.sessionInstanceId = nextIdentity.sessionInstanceId;
    existing.runtimeEpoch = nextIdentity.runtimeEpoch;
    existing.instanceKey = nextIdentity.instanceKey;
    existing.lastEventTs = Math.max(existing.lastEventTs, eventTs);
    existing.updatedAt = Date.now();
    if (!usageChanged) return;
    scheduleKeyNotification(key, existing, (!hadTokens && nowHasTokens) || isTerminal);
    return;
  }

  cancelEntryTimer(existing);
  const entry: StoredSessionUsageEntry = {
    usage: merged,
    source: 'live',
    sessionInstanceId: nextIdentity.sessionInstanceId,
    runtimeEpoch: nextIdentity.runtimeEpoch,
    instanceKey: nextIdentity.instanceKey,
    lastEventTs: eventTs,
    updatedAt: Date.now(),
    lastNotifiedAt: 0,
    pendingTimer: null,
    dirty: false,
  };
  entriesByKey.set(key, entry);
  scheduleKeyNotification(key, entry, true);
}

/**
 * Seed the store from a timeline history/backfill snapshot.
 * - Never clears an existing valid live entry when truncated history has no `usage.update`.
 * - Resets immediately when `instanceIdentity` conflicts with the stored instance.
 * - Does not clobber a newer live entry with an older history event.
 */
export function seedSessionUsageFromHistory(
  scope: SessionUsageScope,
  usage: UsageData | null,
  instanceIdentity?: SessionUsageInstanceIdentity | null,
  latestEventTs?: number,
): void {
  if (!scope.sessionName) return;
  const key = buildSessionUsageKey(scope);
  const incomingIdentity = normalizeIdentity(instanceIdentity);
  const existing = entriesByKey.get(key);
  const instanceReset = Boolean(existing && hasInstanceConflict(existing, incomingIdentity));

  if (instanceReset && existing) {
    cancelEntryTimer(existing);
    entriesByKey.delete(key);
  }

  if (!usage || !hasNonZeroUsageData(usage)) {
    if (instanceReset) notifyKeyListeners(key);
    return;
  }

  const historyTs = typeof latestEventTs === 'number' && Number.isFinite(latestEventTs) ? latestEventTs : 0;
  const activeExisting = instanceReset ? undefined : existing;
  if (activeExisting) {
    if (activeExisting.source === 'live') {
      if (historyTs === 0 || historyTs <= activeExisting.lastEventTs) {
        // Still upgrade instance identity if the live entry predated session metadata.
        if (!activeExisting.sessionInstanceId && incomingIdentity.sessionInstanceId) {
          activeExisting.sessionInstanceId = incomingIdentity.sessionInstanceId;
          activeExisting.instanceKey = normalizeIdentity({
            sessionInstanceId: activeExisting.sessionInstanceId,
            runtimeEpoch: activeExisting.runtimeEpoch ?? incomingIdentity.runtimeEpoch,
          }).instanceKey;
        }
        return;
      }
    } else if (historyTs > 0 && activeExisting.lastEventTs > historyTs) {
      return;
    }

    const nextIdentity = normalizeIdentity({
      sessionInstanceId: incomingIdentity.sessionInstanceId ?? activeExisting.sessionInstanceId,
      runtimeEpoch: incomingIdentity.runtimeEpoch ?? activeExisting.runtimeEpoch,
    });
    const changed = !sameUsageData(activeExisting.usage, usage);
    activeExisting.usage = usage;
    activeExisting.source = historyTs > activeExisting.lastEventTs ? 'history' : activeExisting.source;
    activeExisting.sessionInstanceId = nextIdentity.sessionInstanceId;
    activeExisting.runtimeEpoch = nextIdentity.runtimeEpoch;
    activeExisting.instanceKey = nextIdentity.instanceKey;
    activeExisting.lastEventTs = Math.max(activeExisting.lastEventTs, historyTs);
    activeExisting.updatedAt = Date.now();
    if (changed) notifyKeyListeners(key);
    return;
  }

  const entry: StoredSessionUsageEntry = {
    usage,
    source: 'history',
    sessionInstanceId: incomingIdentity.sessionInstanceId,
    runtimeEpoch: incomingIdentity.runtimeEpoch,
    instanceKey: incomingIdentity.instanceKey,
    lastEventTs: historyTs,
    updatedAt: Date.now(),
    lastNotifiedAt: Date.now(),
    pendingTimer: null,
    dirty: false,
  };
  entriesByKey.set(key, entry);
  notifyKeyListeners(key);
}

export function getSessionUsageSnapshot(
  scope: SessionUsageScope,
  instanceIdentity?: SessionUsageInstanceIdentity | null,
): SessionUsageSnapshot | null {
  if (!scope.sessionName) return null;
  const key = buildSessionUsageKey(scope);
  const entry = entriesByKey.get(key);
  if (!entry) return null;
  const requested = normalizeIdentity(instanceIdentity);
  if (hasInstanceConflict(entry, requested)) return null;
  return toSnapshot(entry);
}

export function subscribeSessionUsage(key: string, listener: () => void): () => void {
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

/**
 * Clear stored usage entries matching an optional scope filter (all entries when omitted).
 */
export function clearSessionUsageScope(filter?: {
  serverId?: string | null;
  externalRelayOrigin?: string | null;
  sessionName?: string;
}): void {
  if (!filter) {
    const affectedKeys = [...new Set([...entriesByKey.keys(), ...listenersByKey.keys()])];
    for (const entry of entriesByKey.values()) {
      cancelEntryTimer(entry);
    }
    entriesByKey.clear();
    for (const key of affectedKeys) {
      notifyKeyListeners(key);
    }
    return;
  }

  if (filter.sessionName) {
    const targetKey = buildSessionUsageKey({
      sessionName: filter.sessionName,
      serverId: filter.serverId,
      externalRelayOrigin: filter.externalRelayOrigin,
    });
    const entry = entriesByKey.get(targetKey);
    if (entry) {
      cancelEntryTimer(entry);
      entriesByKey.delete(targetKey);
      notifyKeyListeners(targetKey);
    }
    return;
  }

  const relayPrefix = filter.externalRelayOrigin ? normalizeRelayOrigin(filter.externalRelayOrigin) : null;
  const serverToken = filter.serverId ?? '';
  const suffixPrefix = relayPrefix
    ? `${relayPrefix}\u0001${serverToken}\0`
    : `${serverToken}\0`;
  const removed: string[] = [];
  for (const [key, entry] of entriesByKey) {
    if (key.startsWith(suffixPrefix)) {
      cancelEntryTimer(entry);
      entriesByKey.delete(key);
      removed.push(key);
    }
  }
  for (const key of removed) {
    notifyKeyListeners(key);
  }
}

export function resetSessionUsageStoreForTests(): void {
  for (const entry of entriesByKey.values()) {
    cancelEntryTimer(entry);
  }
  entriesByKey.clear();
  listenersByKey.clear();
}

registerTimelineAccountCleanup(() => {
  clearSessionUsageScope();
});

/**
 * Resolve the effective `UsageData` displayed in `UsageFooter`:
 * - When no matching live store snapshot exists, return `propUsage` unchanged
 *   (preserves prop-only `<UsageFooter usage={...} />` callers and unit tests).
 * - When a live WS snapshot exists for this exact scoped session + instance,
 *   prefer it so evicted/stale `timelineEvents` never reset the bar to 0%.
 * - When only a history-seeded snapshot exists, use it whenever `propUsage`
 *   has no tokens (e.g. tool burst evicted `usage.update` from `timelineEvents`).
 */
export function resolveEffectiveSessionUsage(
  propUsage: UsageData,
  storeSnapshot: SessionUsageSnapshot | null,
): UsageData {
  if (!storeSnapshot) return propUsage;
  if (storeSnapshot.source === 'live') return storeSnapshot.usage;
  if (!hasNonZeroTokens(propUsage) && hasNonZeroTokens(storeSnapshot.usage)) {
    return storeSnapshot.usage;
  }
  if (!hasNonZeroUsageData(propUsage) && hasNonZeroUsageData(storeSnapshot.usage)) {
    return storeSnapshot.usage;
  }
  return propUsage;
}

/**
 * Leaf Preact hook subscribing strictly to one scoped session's usage snapshot.
 * When `enabled` is false (hidden pane/window), no listener is registered so
 * live ticks cause zero re-renders. When `enabled` is true, reads synchronously
 * during render so reopening never flashes stale data.
 */
export function useSessionLiveUsage(
  scope: SessionUsageScope,
  instanceIdentity: SessionUsageInstanceIdentity | null | undefined,
  enabled = true,
): SessionUsageSnapshot | null {
  const key = useMemo(
    () => (scope.sessionName ? buildSessionUsageKey(scope) : ''),
    [scope.externalRelayOrigin, scope.serverId, scope.sessionName],
  );
  const instanceId = normalizeInstanceToken(instanceIdentity?.sessionInstanceId);
  const runtimeEpoch = normalizeInstanceToken(instanceIdentity?.runtimeEpoch);

  const readCurrent = (): SessionUsageSnapshot | null => {
    if (!enabled || !key) return null;
    const entry = entriesByKey.get(key);
    if (!entry) return null;
    if (hasInstanceConflict(entry, { sessionInstanceId: instanceId, runtimeEpoch })) return null;
    return toSnapshot(entry);
  };

  const snapshot = readCurrent();
  const renderedRef = useRef<SessionUsageSnapshot | null>(snapshot);
  renderedRef.current = snapshot;
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!enabled || !key) return undefined;
    const sync = () => {
      const next = readCurrent();
      const prev = renderedRef.current;
      if (prev === next) return;
      if (
        prev
        && next
        && prev.source === next.source
        && prev.instanceKey === next.instanceKey
        && sameUsageData(prev.usage, next.usage)
      ) {
        return;
      }
      setTick((tick) => tick + 1);
    };
    sync();
    return subscribeSessionUsage(key, sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, instanceId, key, runtimeEpoch]);

  return snapshot;
}
