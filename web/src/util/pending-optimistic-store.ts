import { INCOGNITO_TIMELINE_PAYLOAD } from '@shared/session-incognito-types.js';
import type { TimelineEvent } from '../ws-client.js';
import {
  doesOriginScopeMatch,
  readOptimisticOriginScope,
  type ReconnectOutboxWsClient,
  type ReconnectSendScope,
  type SerializedOptimisticOriginScope,
} from './reconnect-send-outbox-types.js';
import { resolveCanonicalScope } from './reconnect-send-outbox-types.js';

const PENDING_OPTIMISTIC_STORAGE_PREFIX = 'imcodes:pending-optimistic:v1:';
const memoryByCacheKey = new Map<string, Map<string, TimelineEvent>>();

function storageKeyForCacheKey(cacheKey: string): string {
  return `${PENDING_OPTIMISTIC_STORAGE_PREFIX}${cacheKey}`;
}

function makeRecordKey(scope: ReconnectSendScope, commandId: string, ws?: ReconnectOutboxWsClient | null): string {
  return `${resolveCanonicalScope(scope, ws).scopeKey}\0${commandId}`;
}

function isIncognitoEvent(event: TimelineEvent): boolean {
  const entries = Object.entries(INCOGNITO_TIMELINE_PAYLOAD);
  return entries.length > 0 && entries.every(([k, v]) => event.payload[k] === v);
}

function loadFromStorage(cacheKey: string): Map<string, TimelineEvent> {
  const cached = memoryByCacheKey.get(cacheKey);
  if (cached) return cached;
  const loaded = new Map<string, TimelineEvent>();
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(storageKeyForCacheKey(cacheKey));
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const entry = item as { key?: unknown; event?: unknown };
            if (typeof entry.key !== 'string' || !entry.event || typeof entry.event !== 'object') continue;
            const ev = entry.event as TimelineEvent;
            if (ev.payload && typeof ev.payload === 'object' && ev.payload.pending === true) {
              loaded.set(entry.key, ev);
            }
          }
        }
      }
    }
  } catch {
    // Ignore storage read/JSON errors; keep empty map.
  }
  memoryByCacheKey.set(cacheKey, loaded);
  return loaded;
}

function persistToStorage(cacheKey: string, map: Map<string, TimelineEvent>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const key = storageKeyForCacheKey(cacheKey);
    if (map.size === 0) {
      localStorage.removeItem(key);
      return;
    }
    const items = [...map.entries()].map(([recordKey, event]) => ({ key: recordKey, event }));
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // Quota exceeded or restricted storage: in-memory map stays intact and
    // compact preview preserves _originScope + historyPayloadTruncated.
  }
}

export function isTruncatedTimelinePreview(event: TimelineEvent): boolean {
  return event.payload?.historyPayloadTruncated === true || event.payload?.completeness === 'preview';
}

export function savePendingOptimisticCommand(
  cacheKey: string | null | undefined,
  scope: ReconnectSendScope,
  commandId: string,
  event: TimelineEvent,
  opts?: { isIncognito?: boolean; ws?: ReconnectOutboxWsClient | null },
): void {
  if (!cacheKey || !commandId || opts?.isIncognito || isIncognitoEvent(event)) return;
  if (isTruncatedTimelinePreview(event)) return;
  const map = loadFromStorage(cacheKey);
  const recordKey = makeRecordKey(scope, commandId, opts?.ws);
  map.set(recordKey, event);
  persistToStorage(cacheKey, map);
}

export function getPendingOptimisticCommand(
  cacheKey: string | null | undefined,
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): TimelineEvent | undefined {
  if (!cacheKey || !commandId) return undefined;
  const map = loadFromStorage(cacheKey);
  return map.get(makeRecordKey(scope, commandId, ws));
}

export function deletePendingOptimisticCommand(
  cacheKey: string | null | undefined,
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): void {
  if (!cacheKey || !commandId) return;
  const map = loadFromStorage(cacheKey);
  const recordKey = makeRecordKey(scope, commandId, ws);
  if (!map.delete(recordKey)) return;
  persistToStorage(cacheKey, map);
}

/**
 * Restore lossless full pending optimistic records matching `scope` on top of
 * a display snapshot/cache array: replaces truncated previews with the full
 * record and re-attaches evicted pending commands, while leaving foreign
 * account records untouched in storage.
 */
export function restoreFullPendingOptimisticEvents(
  cacheKey: string | null | undefined,
  events: TimelineEvent[],
  scope: ReconnectSendScope,
  ws?: ReconnectOutboxWsClient | null,
): TimelineEvent[] {
  if (!cacheKey) return events;
  const map = loadFromStorage(cacheKey);
  if (map.size === 0) return events;

  const matching: Array<{ commandId: string; event: TimelineEvent; origin: SerializedOptimisticOriginScope | null }> = [];
  for (const ev of map.values()) {
    const cmdId = typeof ev.payload.commandId === 'string' ? ev.payload.commandId : '';
    if (!cmdId) continue;
    const origin = readOptimisticOriginScope(ev.payload);
    if (!origin || !doesOriginScopeMatch(origin, scope, ws)) continue;
    matching.push({ commandId: cmdId, event: ev, origin });
  }
  if (matching.length === 0) return events;

  let next: TimelineEvent[] | null = null;
  const seenCmdIds = new Set<string>();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const cmdId = typeof ev.payload.commandId === 'string' ? ev.payload.commandId : '';
    if (ev.type === 'user.message' && cmdId) {
      const fullMatch = matching.find((m) => m.commandId === cmdId);
      if (fullMatch) {
        seenCmdIds.add(cmdId);
        // Replace truncated preview (or stale partial row) with lossless full pending record.
        if (isTruncatedTimelinePreview(ev)) {
          if (!next) next = [...events];
          next[i] = fullMatch.event;
        }
      }
    }
  }
  for (const m of matching) {
    if (seenCmdIds.has(m.commandId)) continue;
    // Skip re-attaching if an authoritative non-pending echo for the same commandId is already present.
    const echoed = events.some((ev) => (
      ev.type === 'user.message'
      && !isTruncatedTimelinePreview(ev)
      && ev.payload.pending !== true
      && ev.payload.failed !== true
      && ev.payload.commandId === m.commandId
    ));
    if (echoed) {
      deletePendingOptimisticCommand(cacheKey, m.origin ?? scope, m.commandId, ws);
      continue;
    }
    if (!next) next = [...events];
    next.push(m.event);
  }
  return next ?? events;
}

export function resetPendingOptimisticMemoryForTests(): void {
  memoryByCacheKey.clear();
}

export function clearPersistedPendingOptimisticForTests(): void {
  memoryByCacheKey.clear();
  try {
    if (typeof localStorage === 'undefined') return;
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(PENDING_OPTIMISTIC_STORAGE_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) localStorage.removeItem(k);
  } catch {
    // Ignore storage errors in tests.
  }
}
