import { INCOGNITO_TIMELINE_PAYLOAD } from '@shared/session-incognito-types.js';
import type { TimelineEvent } from '../ws-client.js';
import {
  doesOriginScopeMatch,
  readOptimisticOriginScope,
  resolveCanonicalScope,
  type ReconnectOutboxSettledOutcome,
  type ReconnectOutboxWsClient,
  type ReconnectSendScope,
  type SerializedOptimisticOriginScope,
} from './reconnect-send-outbox-types.js';

const PENDING_OPTIMISTIC_STORAGE_PREFIX = 'imcodes:pending-optimistic:v1:';
const PENDING_SETTLED_STORAGE_PREFIX = 'imcodes:pending-settled:v1:';
const MAX_PERSISTED_SETTLED_RECORDS = 500;

interface StoredPendingEntry {
  event: TimelineEvent;
  seq: number;
}

const memoryByCacheKey = new Map<string, Map<string, StoredPendingEntry>>();
const settledMemoryByCacheKey = new Map<string, Map<string, ReconnectOutboxSettledOutcome>>();
let nextPendingSeq = 1;

function pendingStorageKey(cacheKey: string): string {
  return `${PENDING_OPTIMISTIC_STORAGE_PREFIX}${cacheKey}`;
}

function settledStorageKey(cacheKey: string): string {
  return `${PENDING_SETTLED_STORAGE_PREFIX}${cacheKey}`;
}

function makeRecordKey(scope: ReconnectSendScope, commandId: string, ws?: ReconnectOutboxWsClient | null): string {
  return `${resolveCanonicalScope(scope, ws).scopeKey}\0${commandId}`;
}

function isIncognitoEvent(event: TimelineEvent): boolean {
  const entries = Object.entries(INCOGNITO_TIMELINE_PAYLOAD);
  return entries.length > 0 && entries.every(([k, v]) => event.payload[k] === v);
}

function isValidSettledOutcome(value: unknown): value is ReconnectOutboxSettledOutcome {
  if (value === 'accepted' || value === 'echo' || value === 'duplicate_retried') return true;
  if (value && typeof value === 'object' && typeof (value as { terminalError?: unknown }).terminalError === 'string') {
    return true;
  }
  return false;
}

function loadPendingFromStorage(cacheKey: string): Map<string, StoredPendingEntry> {
  const cached = memoryByCacheKey.get(cacheKey);
  if (cached) return cached;
  const loaded = new Map<string, StoredPendingEntry>();
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(pendingStorageKey(cacheKey));
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as { key?: unknown; event?: unknown; seq?: unknown };
            if (typeof rec.key !== 'string' || !rec.event || typeof rec.event !== 'object') continue;
            const ev = rec.event as TimelineEvent;
            if (!ev.payload || typeof ev.payload !== 'object' || ev.payload.pending !== true) continue;
            const seq = typeof rec.seq === 'number' && Number.isFinite(rec.seq) && rec.seq > 0
              ? rec.seq
              : nextPendingSeq++;
            if (seq >= nextPendingSeq) nextPendingSeq = seq + 1;
            loaded.set(rec.key, { event: ev, seq });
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

function persistPendingToStorage(cacheKey: string, map: Map<string, StoredPendingEntry>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const key = pendingStorageKey(cacheKey);
    if (map.size === 0) {
      localStorage.removeItem(key);
      return;
    }
    const items = [...map.entries()].map(([recordKey, rec]) => ({ key: recordKey, event: rec.event, seq: rec.seq }));
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // Quota exceeded or restricted storage: in-memory map stays intact and
    // compact preview preserves _originScope + historyPayloadTruncated.
  }
}

function loadSettledFromStorage(cacheKey: string): Map<string, ReconnectOutboxSettledOutcome> {
  const cached = settledMemoryByCacheKey.get(cacheKey);
  if (cached) return cached;
  const loaded = new Map<string, ReconnectOutboxSettledOutcome>();
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(settledStorageKey(cacheKey));
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as { key?: unknown; outcome?: unknown };
            if (typeof rec.key === 'string' && isValidSettledOutcome(rec.outcome)) {
              loaded.set(rec.key, rec.outcome);
            }
          }
        }
      }
    }
  } catch {
    // Ignore storage read/JSON errors.
  }
  settledMemoryByCacheKey.set(cacheKey, loaded);
  return loaded;
}

function persistSettledToStorage(cacheKey: string, map: Map<string, ReconnectOutboxSettledOutcome>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const key = settledStorageKey(cacheKey);
    if (map.size === 0) {
      localStorage.removeItem(key);
      return;
    }
    const items = [...map.entries()].map(([recordKey, outcome]) => ({ key: recordKey, outcome }));
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // Best-effort persistence.
  }
}

function outcomePriority(outcome: ReconnectOutboxSettledOutcome): number {
  if (outcome === 'echo') return 3;
  if (typeof outcome === 'object') return 3;
  if (outcome === 'accepted') return 2;
  return 1;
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
  const map = loadPendingFromStorage(cacheKey);
  const recordKey = makeRecordKey(scope, commandId, opts?.ws);
  const existing = map.get(recordKey);
  map.set(recordKey, { event, seq: existing?.seq ?? nextPendingSeq++ });
  persistPendingToStorage(cacheKey, map);
}

export function getPendingOptimisticCommand(
  cacheKey: string | null | undefined,
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): TimelineEvent | undefined {
  if (!cacheKey || !commandId) return undefined;
  const map = loadPendingFromStorage(cacheKey);
  return map.get(makeRecordKey(scope, commandId, ws))?.event;
}

export function getPendingOptimisticCommandSeq(
  cacheKey: string | null | undefined,
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): number | undefined {
  if (!cacheKey || !commandId) return undefined;
  const map = loadPendingFromStorage(cacheKey);
  return map.get(makeRecordKey(scope, commandId, ws))?.seq;
}

export function getPersistedPendingSettledOutcome(
  cacheKey: string | null | undefined,
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): ReconnectOutboxSettledOutcome | undefined {
  if (!cacheKey || !commandId) return undefined;
  return loadSettledFromStorage(cacheKey).get(makeRecordKey(scope, commandId, ws));
}

export function deletePendingOptimisticCommand(
  cacheKey: string | null | undefined,
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): void {
  if (!cacheKey || !commandId) return;
  const map = loadPendingFromStorage(cacheKey);
  const recordKey = makeRecordKey(scope, commandId, ws);
  if (!map.delete(recordKey)) return;
  persistPendingToStorage(cacheKey, map);
}

export function recordSettledPendingOptimisticCommand(
  cacheKey: string | null | undefined,
  scope: ReconnectSendScope,
  commandId: string,
  outcome: ReconnectOutboxSettledOutcome,
  opts?: { isIncognito?: boolean; ws?: ReconnectOutboxWsClient | null },
): void {
  if (!cacheKey || !commandId) return;
  const recordKey = makeRecordKey(scope, commandId, opts?.ws);
  const pendingMap = loadPendingFromStorage(cacheKey);
  if (pendingMap.delete(recordKey)) {
    persistPendingToStorage(cacheKey, pendingMap);
  }
  if (opts?.isIncognito) return;
  const settledMap = loadSettledFromStorage(cacheKey);
  const prev = settledMap.get(recordKey);
  if (prev && outcomePriority(prev) > outcomePriority(outcome)) return;
  if (prev) settledMap.delete(recordKey);
  settledMap.set(recordKey, outcome);
  while (settledMap.size > MAX_PERSISTED_SETTLED_RECORDS) {
    const oldest = settledMap.keys().next().value;
    if (oldest === undefined) break;
    settledMap.delete(oldest);
  }
  persistSettledToStorage(cacheKey, settledMap);
}

/**
 * Restore lossless full pending optimistic records matching `scope` cleanly
 * independent of the display snapshot (works even when the snapshot is empty
 * or truncated), ordered stably by original enqueue `seq` (then `ts`), while
 * skipping settled commands and leaving foreign account records untouched.
 */
export function restoreFullPendingOptimisticEvents(
  cacheKey: string | null | undefined,
  events: TimelineEvent[],
  scope: ReconnectSendScope,
  ws?: ReconnectOutboxWsClient | null,
): TimelineEvent[] {
  if (!cacheKey) return events;
  const map = loadPendingFromStorage(cacheKey);
  if (map.size === 0) return events;
  const settledMap = loadSettledFromStorage(cacheKey);

  const matching: Array<{
    recordKey: string;
    commandId: string;
    event: TimelineEvent;
    seq: number;
    origin: SerializedOptimisticOriginScope;
  }> = [];
  let pendingDirty = false;
  for (const [recordKey, rec] of [...map.entries()]) {
    const cmdId = typeof rec.event.payload.commandId === 'string' ? rec.event.payload.commandId : '';
    if (!cmdId) continue;
    const origin = readOptimisticOriginScope(rec.event.payload);
    if (!origin || !doesOriginScopeMatch(origin, scope, ws)) continue;
    if (settledMap.has(recordKey)) {
      map.delete(recordKey);
      pendingDirty = true;
      continue;
    }
    const echoed = events.some((ev) => (
      ev.type === 'user.message'
      && !isTruncatedTimelinePreview(ev)
      && ev.payload.pending !== true
      && ev.payload.failed !== true
      && ev.payload.commandId === cmdId
    ));
    if (echoed) {
      map.delete(recordKey);
      pendingDirty = true;
      recordSettledPendingOptimisticCommand(cacheKey, origin, cmdId, 'echo', { ws });
      continue;
    }
    matching.push({ recordKey, commandId: cmdId, event: rec.event, seq: rec.seq, origin });
  }
  if (pendingDirty) persistPendingToStorage(cacheKey, map);
  if (matching.length === 0) return events;

  matching.sort((a, b) => (a.seq - b.seq) || ((a.event.ts ?? 0) - (b.event.ts ?? 0)));
  const matchingCmdIds = new Set(matching.map((m) => m.commandId));

  let firstPendingIdx = -1;
  let alreadyExact = true;
  let matchedSeen = 0;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const cmdId = typeof ev.payload.commandId === 'string' ? ev.payload.commandId : '';
    if (ev.type === 'user.message' && cmdId && matchingCmdIds.has(cmdId)) {
      const origin = readOptimisticOriginScope(ev.payload);
      if (origin && !doesOriginScopeMatch(origin, scope, ws)) continue;
      if (firstPendingIdx < 0) firstPendingIdx = i;
      const expected = matching[matchedSeen];
      if (!expected || expected.commandId !== cmdId || isTruncatedTimelinePreview(ev)) {
        alreadyExact = false;
      }
      matchedSeen += 1;
    }
  }
  if (matchedSeen !== matching.length) alreadyExact = false;
  if (alreadyExact) return events;

  const insertAt = firstPendingIdx >= 0 ? firstPendingIdx : events.length;
  const result: TimelineEvent[] = [];
  let inserted = false;
  for (let i = 0; i < events.length; i += 1) {
    if (!inserted && i === insertAt) {
      for (const m of matching) result.push(m.event);
      inserted = true;
    }
    const ev = events[i]!;
    const cmdId = typeof ev.payload.commandId === 'string' ? ev.payload.commandId : '';
    if (ev.type === 'user.message' && cmdId && matchingCmdIds.has(cmdId)) {
      const origin = readOptimisticOriginScope(ev.payload);
      if (!origin || doesOriginScopeMatch(origin, scope, ws)) continue;
    }
    result.push(ev);
  }
  if (!inserted) {
    for (const m of matching) result.push(m.event);
  }
  return result;
}

export function resetPendingOptimisticMemoryForTests(): void {
  memoryByCacheKey.clear();
  settledMemoryByCacheKey.clear();
}

export function clearPersistedPendingOptimisticForTests(): void {
  memoryByCacheKey.clear();
  settledMemoryByCacheKey.clear();
  nextPendingSeq = 1;
  try {
    if (typeof localStorage === 'undefined') return;
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(PENDING_OPTIMISTIC_STORAGE_PREFIX) || k.startsWith(PENDING_SETTLED_STORAGE_PREFIX))) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) localStorage.removeItem(k);
  } catch {
    // Ignore storage errors in tests.
  }
}
