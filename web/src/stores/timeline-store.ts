import { useSyncExternalStore } from 'preact/compat';
import type { TimelineEvent } from '../../../src/shared/timeline/types.js';
import { mergeTimelineEvents } from '../../../src/shared/timeline/merge.js';
import {
  getTimelineHistoryMeta,
  isTimelineHistoryCanonicalOrdered,
  markTimelineHistoryReset,
} from '../timeline/timeline-history-meta.js';
import { isConstrainedMobileRuntime } from '../native-platform.js';

export interface TimelineStoreSnapshot {
  events: TimelineEvent[];
  epoch: number;
  seq: number;
}

export interface TimelineStore {
  getSnapshot: () => TimelineStoreSnapshot;
  subscribe: (listener: () => void) => () => void;
  ingest: (event: TimelineEvent, maxEvents?: number) => boolean;
  merge: (events: readonly TimelineEvent[], maxEvents?: number) => boolean;
  replace: (events: TimelineEvent[], epoch?: number, seq?: number, maxEvents?: number) => void;
  remove: (eventId: string) => void;
  reset: () => void;
}

export const MAX_TIMELINE_STORES = 24;
export const MAX_MOBILE_TIMELINE_STORES = 8;

function getMaxTimelineStores(): number {
  return isConstrainedMobileRuntime() ? MAX_MOBILE_TIMELINE_STORES : MAX_TIMELINE_STORES;
}

interface TimelineStoreEntry {
  store: TimelineStore;
  hasListeners: () => boolean;
}

const stores = new Map<string, TimelineStoreEntry>();
let onStoreIdleCallback: ((cacheKey: string) => void) | null = null;

export function setOnTimelineStoreIdle(cb: ((cacheKey: string) => void) | null): void {
  onStoreIdleCallback = cb;
}

function createStore(cacheKey: string): TimelineStoreEntry {
  let snapshot: TimelineStoreSnapshot = { events: [], epoch: 0, seq: 0 };
  const listeners = new Set<() => void>();
  const publish = (next: TimelineStoreSnapshot): void => {
    if (next.events === snapshot.events && next.epoch === snapshot.epoch && next.seq === snapshot.seq) return;
    snapshot = next;
    for (const listener of [...listeners]) listener();
  };
  const merge = (incoming: readonly TimelineEvent[], maxEvents = 300): boolean => {
    if (incoming.length === 0) return false;
    const merged = mergeTimelineEvents(snapshot.events, incoming as TimelineEvent[], maxEvents);
    const bounded = merged === snapshot.events ? snapshot.events : [...merged];
    const epoch = incoming.reduce((max, event) => Math.max(max, event.epoch), snapshot.epoch);
    const seq = incoming.reduce((max, event) => Math.max(max, event.seq), snapshot.seq);
    if (bounded === snapshot.events && epoch === snapshot.epoch && seq === snapshot.seq) return false;
    if (bounded !== snapshot.events) {
      markTimelineHistoryReset(bounded, true);
    }
    publish({ events: bounded, epoch, seq });
    return true;
  };
  const entry: TimelineStoreEntry = {
    hasListeners: () => listeners.size > 0,
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        const current = stores.get(cacheKey);
        if (current && current !== entry) {
          return current.store.subscribe(listener);
        }
        if (!current) {
          stores.set(cacheKey, entry);
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) {
            evictOverflowIdleStores();
            onStoreIdleCallback?.(cacheKey);
          }
        };
      },
      ingest: (event, maxEvents = 300) => merge([event], maxEvents),
      merge,
      replace: (events, epoch = 0, seq = 0, maxEvents = 300) => {
        const wasCanonical = isTimelineHistoryCanonicalOrdered(events);
        const bounded = events.length > maxEvents ? events.slice(-maxEvents) : events;
        if (bounded !== events || !getTimelineHistoryMeta(bounded)) markTimelineHistoryReset(bounded, wasCanonical);
        const nextEpoch = events.reduce((max, event) => Math.max(max, event.epoch), epoch);
        const nextSeq = events.reduce((max, event) => Math.max(max, event.seq), seq);
        publish({ events: bounded, epoch: nextEpoch, seq: nextSeq });
      },
      remove: (eventId) => {
        const wasCanonical = isTimelineHistoryCanonicalOrdered(snapshot.events);
        const next = snapshot.events.filter((event) => event.eventId !== eventId);
        if (next.length !== snapshot.events.length) {
          publish({ ...snapshot, events: markTimelineHistoryReset(next, wasCanonical) });
        }
      },
      reset: () => publish({ events: markTimelineHistoryReset([]), epoch: 0, seq: 0 }),
    },
  };
  return entry;
}

function touchStoreEntry(cacheKey: string, entry: TimelineStoreEntry): void {
  stores.delete(cacheKey);
  stores.set(cacheKey, entry);
}

function evictOverflowIdleStores(protectedKey?: string): void {
  const maxStores = getMaxTimelineStores();
  if (stores.size <= maxStores) return;
  for (const [key, entry] of stores) {
    if (stores.size <= maxStores) break;
    if (key === protectedKey || entry.hasListeners()) continue;
    stores.delete(key);
  }
}

export function getTimelineStore(cacheKey: string): TimelineStore {
  let entry = stores.get(cacheKey);
  if (!entry) {
    entry = createStore(cacheKey);
    stores.set(cacheKey, entry);
    evictOverflowIdleStores(cacheKey);
  } else {
    touchStoreEntry(cacheKey, entry);
  }
  return entry.store;
}

export function peekTimelineStore(cacheKey: string | null | undefined): TimelineStoreSnapshot | null {
  if (!cacheKey) return null;
  const entry = stores.get(cacheKey);
  return entry ? entry.store.getSnapshot() : EMPTY_SNAPSHOT;
}

export function hasTimelineStoreSubscribers(cacheKey: string): boolean {
  return stores.get(cacheKey)?.hasListeners() ?? false;
}

export function getTimelineStoreKeys(): string[] {
  return [...stores.keys()];
}

export function pruneIdleTimelineStores(activeKeys?: ReadonlySet<string>): string[] {
  const evicted: string[] = [];
  for (const [key, entry] of stores) {
    if (activeKeys?.has(key) || entry.hasListeners()) continue;
    stores.delete(key);
    evicted.push(key);
  }
  return evicted;
}

export function evictTimelineStoreIfIdle(cacheKey: string): boolean {
  const entry = stores.get(cacheKey);
  if (!entry || entry.hasListeners()) return false;
  return stores.delete(cacheKey);
}

/** Evict oldest idle stores that exceed the active runtime's hot store budget. */
export function enforceTimelineStoreLimit(): void {
  evictOverflowIdleStores();
}

/**
 * Compact oversized in-memory stores to their newest `maxEvents` tail under mobile memory pressure.
 * Preserves canonical ordering provenance so older pages remain loadable from TimelineDB/daemon.
 */
export function compactSubscribedTimelineStores(maxEvents: number): string[] {
  if (maxEvents <= 0) return [];
  const compacted: string[] = [];
  for (const [key, entry] of stores) {
    const snap = entry.store.getSnapshot();
    if (snap.events.length <= maxEvents) continue;
    const wasCanonical = isTimelineHistoryCanonicalOrdered(snap.events);
    const trimmed = markTimelineHistoryReset(snap.events.slice(snap.events.length - maxEvents), wasCanonical);
    entry.store.replace(trimmed, snap.epoch, snap.seq, maxEvents);
    compacted.push(key);
  }
  return compacted;
}

export function useTimelineStore(cacheKey: string | null | undefined): TimelineStoreSnapshot {
  const store = cacheKey ? getTimelineStore(cacheKey) : null;
  const empty = EMPTY_SNAPSHOT;
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : () => empty,
  );
}

const EMPTY_SNAPSHOT: TimelineStoreSnapshot = { events: [], epoch: 0, seq: 0 };
const noopSubscribe = () => () => {};

export function __resetTimelineStoresForTests(): void {
  stores.clear();
}

