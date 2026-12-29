import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  isAuthoritativeUsageContextWindowSource,
  isUsageContextWindowSource,
  usageContextWindowSourceRank,
} from '@shared/usage-context-window.js';
import type { CodexStatusSnapshot } from '@shared/codex-status.js';
import { buildPaneSessionKey } from '../aggregate-ws-pool.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import { doesTimelineEventMatchSessionInstance } from '../session-state-updates.js';
import { registerTimelineAccountCleanup } from '../timeline-account-cleanup.js';
import { isPlausibleUsagePayload, type UsageData } from '../usage-data.js';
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
  hasExplicitTokens: boolean;
  instanceKey: string;
  sessionInstanceId: string | null;
  runtimeEpoch: string | null;
  lastEventTs: number;
  updatedAt: number;
}

interface FieldOrderCursor {
  ts: number;
  seq: number;
  eventId: string | null;
  source: SessionUsageSource;
}

interface StoredSessionUsageEntry extends SessionUsageSnapshot {
  tokensOrder: FieldOrderCursor | null;
  contextOrder: FieldOrderCursor | null;
  modelOrder: FieldOrderCursor | null;
  codexStatusOrder: FieldOrderCursor | null;
  cachedSnapshot: SessionUsageSnapshot;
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

function isCodexStatusSnapshot(value: unknown): value is CodexStatusSnapshot {
  return !!value && typeof value === 'object' && 'capturedAt' in value;
}

function isExplicitTokenValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidContextWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function compareFieldOrder(incoming: FieldOrderCursor, existing: FieldOrderCursor | null): number {
  if (!existing) return 1;
  if (incoming.ts !== existing.ts) return incoming.ts > existing.ts ? 1 : -1;
  // Same eventId update (e.g. streaming -> final correction) is always accepted.
  if (incoming.eventId && existing.eventId && incoming.eventId === existing.eventId) {
    return incoming.source === 'history' && existing.source === 'live' ? 0 : 1;
  }
  if (incoming.seq !== existing.seq) return incoming.seq > existing.seq ? 1 : -1;
  if (incoming.source === 'history' && existing.source === 'live') return -1;
  return 1;
}

function makeOrderCursor(event: TimelineEvent, source: SessionUsageSource, fallbackTs = 0): FieldOrderCursor {
  const ts = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : fallbackTs;
  const seq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : 0;
  const eventId = typeof event.eventId === 'string' && event.eventId.length > 0 ? event.eventId : null;
  return { ts, seq, eventId, source };
}

function buildSnapshot(entry: Pick<StoredSessionUsageEntry, 'usage' | 'source' | 'tokensOrder' | 'instanceKey' | 'sessionInstanceId' | 'runtimeEpoch' | 'lastEventTs' | 'updatedAt'>): SessionUsageSnapshot {
  return {
    usage: entry.usage,
    source: entry.source,
    hasExplicitTokens: entry.tokensOrder !== null,
    instanceKey: entry.instanceKey,
    sessionInstanceId: entry.sessionInstanceId,
    runtimeEpoch: entry.runtimeEpoch,
    lastEventTs: entry.lastEventTs,
    updatedAt: entry.updatedAt,
  };
}

function refreshCachedSnapshot(entry: StoredSessionUsageEntry): void {
  const prev = entry.cachedSnapshot;
  const hasExplicitTokens = entry.tokensOrder !== null;
  if (
    prev.usage === entry.usage
    && prev.source === entry.source
    && prev.hasExplicitTokens === hasExplicitTokens
    && prev.instanceKey === entry.instanceKey
  ) {
    return;
  }
  entry.cachedSnapshot = buildSnapshot(entry);
}

function backfillMissingInstanceIdentity(
  entry: StoredSessionUsageEntry,
  incoming: { sessionInstanceId: string | null; runtimeEpoch: string | null },
): boolean {
  let changed = false;
  if (!entry.sessionInstanceId && incoming.sessionInstanceId) {
    entry.sessionInstanceId = incoming.sessionInstanceId;
    changed = true;
  }
  if (!entry.runtimeEpoch && incoming.runtimeEpoch) {
    entry.runtimeEpoch = incoming.runtimeEpoch;
    changed = true;
  }
  if (changed) {
    entry.instanceKey = normalizeIdentity({
      sessionInstanceId: entry.sessionInstanceId,
      runtimeEpoch: entry.runtimeEpoch,
    }).instanceKey;
    refreshCachedSnapshot(entry);
  }
  return changed;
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

function cancelEntryTimer(entry: StoredSessionUsageEntry | undefined): void {
  if (!entry || entry.pendingTimer === null) return;
  clearTimeout(entry.pendingTimer);
  entry.pendingTimer = null;
}

function hasExplicitIdentity(identity: { sessionInstanceId: string | null; runtimeEpoch: string | null }): boolean {
  return Boolean(identity.sessionInstanceId || identity.runtimeEpoch);
}

function getEventInstanceIdentity(event: TimelineEvent): {
  sessionInstanceId: string | null;
  runtimeEpoch: string | null;
  instanceKey: string;
} {
  const payload = event.payload as Record<string, unknown> | undefined;
  const sessionInstanceId = normalizeInstanceToken(
    (event as { sessionInstanceId?: string | null }).sessionInstanceId
    ?? (typeof payload?.sessionInstanceId === 'string' ? payload.sessionInstanceId : null),
  );
  const runtimeEpoch = normalizeInstanceToken(
    (event as { runtimeEpoch?: string | number | null }).runtimeEpoch
    ?? (typeof payload?.runtimeEpoch === 'string' || typeof payload?.runtimeEpoch === 'number' ? payload.runtimeEpoch : null),
  );
  return normalizeIdentity({ sessionInstanceId, runtimeEpoch });
}

function extractEventIdentity(event: TimelineEvent, sessionTarget?: SessionUsageInstanceIdentity | null): {
  sessionInstanceId: string | null;
  runtimeEpoch: string | null;
  instanceKey: string;
} {
  const raw = getEventInstanceIdentity(event);
  const targetId = normalizeInstanceToken(sessionTarget?.sessionInstanceId);
  const targetEpoch = normalizeInstanceToken(sessionTarget?.runtimeEpoch);
  return normalizeIdentity({
    sessionInstanceId: targetId ?? raw.sessionInstanceId,
    runtimeEpoch: targetEpoch ?? raw.runtimeEpoch,
  });
}

interface MergeResult {
  usage: UsageData;
  changed: boolean;
  tokensOrder: FieldOrderCursor | null;
  contextOrder: FieldOrderCursor | null;
  modelOrder: FieldOrderCursor | null;
  codexStatusOrder: FieldOrderCursor | null;
}

/**
 * Merge a single `usage.update` payload into per-field state using independent
 * `(ts, seq, eventId)` cursors for tokens, contextWindow, model, and codexStatus:
 * - Rejects frames whose own declared contextWindow makes tokens exceed 1.05x
 *   (preventing bogus counts from being validated against an older larger window).
 * - Distinguishes missing fields from explicit `0` so metadata-only frames never
 *   wipe valid tokens and older history can fill an empty token slot without
 *   rolling back a newer live count.
 * - Preserves the exact previous `usage` object reference when structurally equal.
 */
function mergeUsageFrameWithFieldCursors(
  existing: StoredSessionUsageEntry | undefined,
  payload: Record<string, unknown>,
  order: FieldOrderCursor,
): MergeResult | null {
  const prevUsage: UsageData = existing?.usage ?? { inputTokens: 0, cacheTokens: 0, contextWindow: 0 };
  let nextTokensOrder = existing?.tokensOrder ?? null;
  let nextContextOrder = existing?.contextOrder ?? null;
  let nextModelOrder = existing?.modelOrder ?? null;
  let nextCodexOrder = existing?.codexStatusOrder ?? null;

  const hasTokenSnapshot = isExplicitTokenValue(payload.inputTokens);
  const hasExplicitWindow = isValidContextWindow(payload.contextWindow);
  const payloadIsPlausible = hasTokenSnapshot && isPlausibleUsagePayload(payload);

  // Reject any frame that exceeds 1.05x of its OWN declared contextWindow before
  // touching tokens, contextWindow, or any ordering cursor.
  if (hasTokenSnapshot && hasExplicitWindow && !payloadIsPlausible) {
    return null;
  }

  let inputTokens = prevUsage.inputTokens;
  let cacheTokens = prevUsage.cacheTokens;
  let contextWindow = prevUsage.contextWindow;
  let contextWindowSource = prevUsage.contextWindowSource;
  let model = prevUsage.model;
  let codexStatus = prevUsage.codexStatus;
  let changed = false;

  if (typeof payload.model === 'string' && payload.model.length > 0 && compareFieldOrder(order, nextModelOrder) > 0) {
    if (model !== payload.model) {
      model = payload.model;
      changed = true;
    }
    nextModelOrder = order;
  }

  const incomingContextSource = isUsageContextWindowSource(payload.contextWindowSource)
    ? payload.contextWindowSource
    : undefined;
  if (hasExplicitWindow && (!hasTokenSnapshot || payloadIsPlausible) && compareFieldOrder(order, nextContextOrder) > 0) {
    const modelChanged = typeof prevUsage.model === 'string'
      && typeof payload.model === 'string'
      && prevUsage.model !== payload.model;
    const contextSourceIsCurrent = modelChanged
      || isAuthoritativeUsageContextWindowSource(incomingContextSource)
      || usageContextWindowSourceRank(incomingContextSource) >= usageContextWindowSourceRank(contextWindowSource);
    if (contextSourceIsCurrent) {
      if (contextWindow !== payload.contextWindow || contextWindowSource !== incomingContextSource) {
        contextWindow = payload.contextWindow as number;
        contextWindowSource = incomingContextSource;
        changed = true;
      }
      nextContextOrder = order;
    }
  }

  if (isCodexStatusSnapshot(payload.codexStatus) && compareFieldOrder(order, nextCodexOrder) > 0) {
    if (codexStatus?.capturedAt !== payload.codexStatus.capturedAt) {
      codexStatus = payload.codexStatus;
      changed = true;
    }
    nextCodexOrder = order;
  }

  if (hasTokenSnapshot && compareFieldOrder(order, nextTokensOrder) > 0) {
    const candidate = {
      ...payload,
      ...(contextWindow > 0 ? {
        contextWindow,
        ...(contextWindowSource ? { contextWindowSource } : {}),
      } : {}),
      ...(model ? { model } : {}),
    };
    if (isPlausibleUsagePayload(candidate)) {
      const nextIn = payload.inputTokens as number;
      const nextCache = isExplicitTokenValue(payload.cacheTokens) ? payload.cacheTokens : 0;
      if (inputTokens !== nextIn || cacheTokens !== nextCache) {
        inputTokens = nextIn;
        cacheTokens = nextCache;
        changed = true;
      }
      nextTokensOrder = order;
    }
  }

  const nextUsage: UsageData = changed
    ? {
        inputTokens,
        cacheTokens,
        contextWindow,
        ...(contextWindowSource !== undefined ? { contextWindowSource } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(codexStatus !== undefined ? { codexStatus } : {}),
      }
    : prevUsage;

  if (!existing && !hasNonZeroUsageData(nextUsage) && !hasTokenSnapshot) {
    return null;
  }

  return {
    usage: nextUsage,
    changed,
    tokensOrder: nextTokensOrder,
    contextOrder: nextContextOrder,
    modelOrder: nextModelOrder,
    codexStatusOrder: nextCodexOrder,
  };
}

function applyUsageFrame(
  scope: SessionUsageScope,
  event: TimelineEvent,
  source: SessionUsageSource,
  sessionTarget?: SessionUsageInstanceIdentity | null,
): void {
  if (event.type !== 'usage.update' || !scope.sessionName) return;
  if (sessionTarget && !doesTimelineEventMatchSessionInstance(event, {
    sessionInstanceId: sessionTarget.sessionInstanceId ?? undefined,
    runtimeEpoch: sessionTarget.runtimeEpoch != null ? String(sessionTarget.runtimeEpoch) : undefined,
  })) {
    return;
  }

  const key = buildSessionUsageKey(scope);
  const targetIdentity = normalizeIdentity(sessionTarget);
  const incomingIdentity = extractEventIdentity(event, sessionTarget);
  const order = makeOrderCursor(event, source, source === 'live' ? Date.now() : 0);
  const existing = entriesByKey.get(key);
  const targetConflictsExisting = Boolean(existing && hasInstanceConflict(existing, targetIdentity));
  const instanceReset = Boolean(existing && hasInstanceConflict(existing, incomingIdentity));
  if (instanceReset && existing) {
    if (!targetConflictsExisting) {
      // Only a dimension explicitly declared by `sessionTarget` can confirm a
      // target switch. When the conflict comes solely from an event-supplied
      // dimension (untargeted or partial-identity observer), history replay must
      // never reset an existing instance and delayed live frames must not roll
      // it back.
      if (source === 'history') return;
      if (source === 'live' && order.ts < existing.lastEventTs) return;
    }
    cancelEntryTimer(existing);
    entriesByKey.delete(key);
  }

  const activeExisting = instanceReset ? undefined : existing;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const isTerminal = payload.streaming === false;

  const merged = mergeUsageFrameWithFieldCursors(activeExisting, payload, order);
  if (!merged) {
    if (activeExisting) {
      backfillMissingInstanceIdentity(activeExisting, incomingIdentity);
      if (source === 'live' && isTerminal && activeExisting.dirty) {
        notifyKeyListeners(key);
      }
    } else if (instanceReset) {
      notifyKeyListeners(key);
    }
    return;
  }

  if (activeExisting) {
    const hadTokens = hasNonZeroTokens(activeExisting.usage);
    const nowHasTokens = hasNonZeroTokens(merged.usage);
    activeExisting.tokensOrder = merged.tokensOrder;
    activeExisting.contextOrder = merged.contextOrder;
    activeExisting.modelOrder = merged.modelOrder;
    activeExisting.codexStatusOrder = merged.codexStatusOrder;
    if (source === 'live' && activeExisting.source !== 'live') {
      activeExisting.source = 'live';
    }
    if (order.ts > activeExisting.lastEventTs) {
      activeExisting.lastEventTs = order.ts;
    }
    backfillMissingInstanceIdentity(activeExisting, incomingIdentity);
    if (merged.changed) {
      activeExisting.usage = merged.usage;
      activeExisting.updatedAt = Date.now();
      refreshCachedSnapshot(activeExisting);
      if (source === 'live') {
        scheduleKeyNotification(key, activeExisting, (!hadTokens && nowHasTokens) || isTerminal);
      } else {
        notifyKeyListeners(key);
      }
      return;
    }
    refreshCachedSnapshot(activeExisting);
    // Structurally equal terminal frame must flush any pending throttled dirty change immediately.
    if (source === 'live' && isTerminal && activeExisting.dirty) {
      notifyKeyListeners(key);
    }
    return;
  }

  const entry: StoredSessionUsageEntry = {
    usage: merged.usage,
    source,
    hasExplicitTokens: merged.tokensOrder !== null,
    sessionInstanceId: incomingIdentity.sessionInstanceId,
    runtimeEpoch: incomingIdentity.runtimeEpoch,
    instanceKey: incomingIdentity.instanceKey,
    tokensOrder: merged.tokensOrder,
    contextOrder: merged.contextOrder,
    modelOrder: merged.modelOrder,
    codexStatusOrder: merged.codexStatusOrder,
    lastEventTs: order.ts,
    updatedAt: Date.now(),
    cachedSnapshot: null as unknown as SessionUsageSnapshot,
    lastNotifiedAt: 0,
    pendingTimer: null,
    dirty: false,
  };
  entry.cachedSnapshot = buildSnapshot(entry);
  entriesByKey.set(key, entry);
  if (source === 'live') {
    scheduleKeyNotification(key, entry, true);
  } else {
    notifyKeyListeners(key);
  }
}

/**
 * Ingest a live `usage.update` event into the fine-grained store without adding
 * it to rendered `timelineEvents`.
 */
export function ingestSessionUsageEvent(
  scope: SessionUsageScope,
  event: TimelineEvent,
  sessionTarget?: SessionUsageInstanceIdentity | null,
): void {
  applyUsageFrame(scope, event, 'live', sessionTarget);
}

/**
 * Seed the store from matching historical `usage.update` events using exact
 * per-field `(ts, seq, eventId)` merging so history fills missing token/meta
 * fields without clobbering newer live counts, and backfills missing instance
 * metadata even when history has no usage events.
 */
export function seedSessionUsageFromEvents(
  scope: SessionUsageScope,
  events: readonly TimelineEvent[],
  instanceIdentity?: SessionUsageInstanceIdentity | null,
): void {
  if (!scope.sessionName) return;
  const key = buildSessionUsageKey(scope);
  const incomingIdentity = normalizeIdentity(instanceIdentity);
  const existing = entriesByKey.get(key);
  // Only a dimension explicitly declared by `instanceIdentity` can confirm a
  // target switch; partial or empty identities must preserve existing fields.
  const instanceReset = Boolean(existing && hasInstanceConflict(existing, incomingIdentity));
  if (instanceReset && existing) {
    cancelEntryTimer(existing);
    entriesByKey.delete(key);
  }

  const activeExisting = instanceReset ? undefined : existing;
  let filterIdentity: { sessionInstanceId: string | null; runtimeEpoch: string | null } | null = null;
  if (activeExisting && hasExplicitIdentity(activeExisting)) {
    // Merge caller's declared dimensions with the active instance so missing
    // dimensions on a partial/empty target cannot admit stale conflicting rows.
    filterIdentity = {
      sessionInstanceId: incomingIdentity.sessionInstanceId ?? activeExisting.sessionInstanceId,
      runtimeEpoch: incomingIdentity.runtimeEpoch ?? activeExisting.runtimeEpoch,
    };
  } else {
    // No active explicit instance: start from caller's declared identity (if any)
    // and fill missing dimensions from the newest compatible explicit event in
    // the batch so mixed histories never flicker through or seed older rows.
    let batchId: { sessionInstanceId: string | null; runtimeEpoch: string | null } | null = null;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!;
      if (ev.type !== 'usage.update') continue;
      const evId = getEventInstanceIdentity(ev);
      if (!hasExplicitIdentity(evId) || hasInstanceConflict(incomingIdentity, evId)) continue;
      batchId = {
        sessionInstanceId: incomingIdentity.sessionInstanceId ?? evId.sessionInstanceId,
        runtimeEpoch: incomingIdentity.runtimeEpoch ?? evId.runtimeEpoch,
      };
      break;
    }
    filterIdentity = batchId ?? (hasExplicitIdentity(incomingIdentity) ? incomingIdentity : null);
  }

  let matchedAny = false;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.type !== 'usage.update') continue;
    if (filterIdentity && hasInstanceConflict(filterIdentity, getEventInstanceIdentity(ev))) {
      continue;
    }
    matchedAny = true;
    applyUsageFrame(scope, ev, 'history', instanceIdentity);
  }

  if (!matchedAny) {
    const current = entriesByKey.get(key);
    if (current) {
      backfillMissingInstanceIdentity(current, incomingIdentity);
    } else if (instanceReset) {
      notifyKeyListeners(key);
    }
  }
}

/**
 * Legacy helper: seed from a pre-extracted `UsageData` snapshot.
 * Backfills missing `sessionInstanceId` and `runtimeEpoch` BEFORE any early return,
 * resets cleanly on instance conflict, and never wipes an existing valid live entry
 * when truncated history has no usage.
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

  const activeExisting = instanceReset ? undefined : existing;
  if (!usage || !hasNonZeroUsageData(usage)) {
    if (activeExisting) {
      backfillMissingInstanceIdentity(activeExisting, incomingIdentity);
    } else if (instanceReset) {
      notifyKeyListeners(key);
    }
    return;
  }

  const ts = typeof latestEventTs === 'number' && Number.isFinite(latestEventTs) ? latestEventTs : 0;
  const syntheticPayload: Record<string, unknown> = {
    ...(usage.inputTokens > 0 || usage.cacheTokens > 0
      ? { inputTokens: usage.inputTokens, cacheTokens: usage.cacheTokens }
      : {}),
    ...(usage.contextWindow > 0 ? { contextWindow: usage.contextWindow } : {}),
    ...(usage.contextWindowSource !== undefined ? { contextWindowSource: usage.contextWindowSource } : {}),
    ...(usage.model !== undefined ? { model: usage.model } : {}),
    ...(usage.codexStatus !== undefined ? { codexStatus: usage.codexStatus } : {}),
  };
  applyUsageFrame(
    scope,
    {
      eventId: '',
      sessionId: scope.sessionName,
      ts,
      seq: 0,
      epoch: 0,
      source: 'daemon',
      confidence: 'high',
      type: 'usage.update',
      payload: syntheticPayload,
    } as TimelineEvent,
    'history',
    instanceIdentity,
  );
  const after = entriesByKey.get(key);
  if (after) backfillMissingInstanceIdentity(after, incomingIdentity);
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
  return entry.cachedSnapshot;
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

export function resolveEffectiveSessionUsage(
  propUsage: UsageData,
  storeSnapshot: SessionUsageSnapshot | null,
): UsageData {
  if (!storeSnapshot) return propUsage;
  if (storeSnapshot.source === 'live') {
    // If live only carries metadata (no token frame yet) and propUsage has valid tokens,
    // keep propUsage tokens so the bar never drops to 0%. Explicit live 0 tokens win.
    if (!storeSnapshot.hasExplicitTokens && hasNonZeroTokens(propUsage)) {
      return {
        ...storeSnapshot.usage,
        inputTokens: propUsage.inputTokens,
        cacheTokens: propUsage.cacheTokens,
        contextWindow: storeSnapshot.usage.contextWindow || propUsage.contextWindow,
      };
    }
    return storeSnapshot.usage;
  }
  if (!hasNonZeroTokens(propUsage) && hasNonZeroTokens(storeSnapshot.usage)) {
    return storeSnapshot.usage;
  }
  if (!hasNonZeroUsageData(propUsage) && hasNonZeroUsageData(storeSnapshot.usage)) {
    return storeSnapshot.usage;
  }
  return propUsage;
}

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
    return entry.cachedSnapshot;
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
