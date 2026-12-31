/**
 * @vitest-environment jsdom
 *
 * Regression & write-amplification tests for `imcodes:pending-settled:v1:*`:
 * prevents synchronous localStorage WAL storms on iOS WKWebView while keeping
 * cross-account isolation and a321ce325 cold-reload guarantees intact.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/preact';
import { h } from 'preact';
import { useEffect } from 'preact/hooks';
import type { ServerMessage, TimelineEvent, WsClient } from '../src/ws-client.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    fetchTimelineHistoryHttp: vi.fn(async () => ({ events: [] })),
    sendSessionViaHttp: vi.fn(async () => { throw new Error('http unavailable in test'); }),
  };
});

import {
  __clearPersistedTimelineSnapshotsForTests,
  __resetTimelineCacheForTests,
  useTimeline,
  type UseTimelineResult,
} from '../src/hooks/useTimeline.js';
import {
  PENDING_SETTLED_STORAGE_PREFIX,
  clearPersistedPendingOptimisticForTests,
  compactOversizedPendingSettledStorage,
  getPersistedPendingSettledOutcome,
  hasPendingOptimisticCommand,
  recordSettledPendingOptimisticCommand,
  recordSettledPendingOptimisticCommandsBatch,
  resetPendingOptimisticMemoryForTests,
  restoreFullPendingOptimisticEvents,
  savePendingOptimisticCommand,
} from '../src/util/pending-optimistic-store.js';
import {
  FILE_BROWSER_SNAPSHOT_KEY_PREFIX,
  TERMINAL_FRAME_STORAGE_PREFIX,
  TIMELINE_SNAPSHOT_STORAGE_PREFIX,
  safeLocalStorageSetItem,
  writeCriticalStorageItemDetailed,
} from '../src/local-storage-quota.js';
import { resetReconnectOutboxForTests } from '../src/util/reconnect-send-outbox.js';

const PENDING_OPTIMISTIC_PREFIX = 'imcodes:pending-optimistic:v1:';

class QuotaFakeStorage implements Storage {
  private readonly store = new Map<string, string>();
  maxTotalLength = Number.POSITIVE_INFINITY;

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    const previousLength = this.store.get(key)?.length ?? 0;
    const totalLength = Array.from(this.store.values()).reduce((sum, item) => sum + item.length, 0);
    if (totalLength - previousLength + value.length > this.maxTotalLength) {
      throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
    }
    this.store.set(key, value);
  }
}

function makePendingUserEvent(
  commandId: string,
  text: string,
  ts: number,
  origin: { accountUserId?: string | null; serverId?: string | null; sessionName: string; externalRelayOrigin?: string | null },
): TimelineEvent {
  return {
    eventId: `optimistic:${origin.sessionName}:${commandId}`,
    sessionId: origin.sessionName,
    ts,
    seq: ts,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'user.message',
    payload: {
      text,
      commandId,
      pending: true,
      _originScope: {
        externalRelayOrigin: origin.externalRelayOrigin ?? null,
        accountUserId: origin.accountUserId ?? null,
        serverId: origin.serverId ?? null,
        sessionName: origin.sessionName,
      },
    },
  };
}

function makeAuthoritativeUserEvent(commandId: string, text: string, ts: number, sessionId = 'deck_test_brain'): TimelineEvent {
  return {
    eventId: `ev-${commandId}`,
    sessionId,
    ts,
    seq: ts,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'user.message',
    payload: {
      text,
      commandId,
    },
  };
}

function countPrefixWrites(spy: ReturnType<typeof vi.spyOn>, prefix: string): number {
  return spy.mock.calls.filter(([k]) => typeof k === 'string' && k.startsWith(prefix)).length;
}

describe('pending-optimistic-store write amplification & compaction', () => {
  beforeEach(() => {
    clearPersistedPendingOptimisticForTests();
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
    clearPersistedPendingOptimisticForTests();
    resetReconnectOutboxForTests();
    window.localStorage.clear();
  });

  it('short-circuits duplicate settled outcomes and preserves priority with zero redundant writes', () => {
    const scope = { serverId: 'srv-1', sessionName: 'deck_a_brain', accountUserId: 'acc-1' };
    const cacheKey = 'srv-1:deck_a_brain';
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'cmd-echo', 'echo')).toBe(true);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(1);

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'cmd-echo', 'echo')).toBe(false);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(1);

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'cmd-err', { terminalError: 'boom' })).toBe(true);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(2);

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'cmd-err', { terminalError: 'boom' })).toBe(false);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(2);

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'cmd-acc', 'accepted')).toBe(true);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(3);

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'cmd-acc', 'accepted')).toBe(false);
    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'cmd-acc', 'duplicate_retried')).toBe(false);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(3);

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'cmd-acc', 'echo')).toBe(true);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(4);
    expect(getPersistedPendingSettledOutcome(cacheKey, scope, 'cmd-acc')).toBe('echo');
  });

  it('skips untracked commands when onlyIfTracked is true while still upgrading tracked ones', () => {
    const scope = { serverId: 'srv-1', sessionName: 'deck_a_brain', accountUserId: 'acc-1' };
    const cacheKey = 'srv-1:deck_a_brain';
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'foreign-cmd', 'echo', { onlyIfTracked: true })).toBe(false);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(0);

    savePendingOptimisticCommand(cacheKey, scope, 'local-cmd', makePendingUserEvent('local-cmd', 'hi', 1, scope));
    expect(hasPendingOptimisticCommand(cacheKey, scope, 'local-cmd')).toBe(true);
    setItemSpy.mockClear();

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'local-cmd', 'accepted', { onlyIfTracked: true })).toBe(true);
    expect(hasPendingOptimisticCommand(cacheKey, scope, 'local-cmd')).toBe(false);
    expect(countPrefixWrites(setItemSpy, PENDING_OPTIMISTIC_PREFIX)).toBe(0);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(1);

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'local-cmd', 'echo', { onlyIfTracked: true })).toBe(true);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(2);
    expect(getPersistedPendingSettledOutcome(cacheKey, scope, 'local-cmd')).toBe('echo');
  });

  it('compacts legacy 500-entry settled blobs to newest 64 entries and drops corrupt JSON cleanly', () => {
    const scope = { serverId: 'srv-1', sessionName: 'deck_legacy_brain', accountUserId: 'acc-1' };
    const cacheKey = 'srv-1:deck_legacy_brain';
    const legacyKey = `${PENDING_SETTLED_STORAGE_PREFIX}${cacheKey}`;
    const legacyItems = Array.from({ length: 500 }, (_, i) => ({
      key: `${JSON.stringify(['', 'acc-1', 'srv-1', 'deck_legacy_brain'])}\0cmd-${i}`,
      outcome: 'echo',
    }));
    legacyItems.push({ key: `${JSON.stringify(['', 'acc-1', 'srv-1', 'deck_legacy_brain'])}\0cmd-10`, outcome: 'echo' });
    legacyItems.push({ key: 123 as unknown as string, outcome: 'echo' });
    window.localStorage.setItem(legacyKey, JSON.stringify(legacyItems));
    window.localStorage.setItem(`${PENDING_SETTLED_STORAGE_PREFIX}corrupt`, '{bad-json');

    expect(compactOversizedPendingSettledStorage(window.localStorage)).toBe(2);
    const parsed = JSON.parse(window.localStorage.getItem(legacyKey)!) as Array<{ key: string; outcome: string }>;
    expect(parsed).toHaveLength(64);
    expect(parsed[0]!.key).toContain('cmd-437');
    expect(parsed[63]!.key).toContain('cmd-10');
    expect(window.localStorage.getItem(`${PENDING_SETTLED_STORAGE_PREFIX}corrupt`)).toBeNull();

    // Cold loadSettledFromStorage compacts in memory ONLY (0 writes on read) and flushes on next real settlement.
    resetPendingOptimisticMemoryForTests();
    const reloadItems = Array.from({ length: 200 }, (_, i) => ({
      key: `${JSON.stringify(['', 'acc-1', 'srv-1', 'deck_legacy_brain'])}\0reload-${i}`,
      outcome: 'echo',
    }));
    window.localStorage.setItem(legacyKey, JSON.stringify(reloadItems));
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    expect(getPersistedPendingSettledOutcome(cacheKey, scope, 'reload-199')).toBe('echo');
    expect(getPersistedPendingSettledOutcome(cacheKey, scope, 'reload-0')).toBeUndefined();
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(0);

    expect(recordSettledPendingOptimisticCommand(cacheKey, scope, 'reload-new', 'echo')).toBe(true);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(1);
    const reloaded = JSON.parse(window.localStorage.getItem(legacyKey)!) as Array<{ key: string }>;
    expect(reloaded).toHaveLength(64);
    expect(reloaded[0]!.key).toContain('reload-137');
    expect(reloaded[63]!.key).toContain('reload-new');
  });

  it('batches restoreFullPendingOptimisticEvents echo cleanup into at most one write per store', () => {
    const scope = { serverId: 'srv-1', sessionName: 'deck_batch_brain', accountUserId: 'acc-1' };
    const cacheKey = 'srv-1:deck_batch_brain';
    const echoedEvents: TimelineEvent[] = [];
    for (let i = 0; i < 10; i += 1) {
      const cmdId = `batch-cmd-${i}`;
      savePendingOptimisticCommand(cacheKey, scope, cmdId, makePendingUserEvent(cmdId, `msg ${i}`, i + 1, scope));
      echoedEvents.push(makeAuthoritativeUserEvent(cmdId, `msg ${i}`, i + 100, scope.sessionName));
    }
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    const result = restoreFullPendingOptimisticEvents(cacheKey, echoedEvents, scope);
    expect(result).toHaveLength(10);
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(1);
    expect(countPrefixWrites(setItemSpy, PENDING_OPTIMISTIC_PREFIX)).toBe(0);
    expect(window.localStorage.getItem(`${PENDING_OPTIMISTIC_PREFIX}${cacheKey}`)).toBeNull();
  });

  it('enforces strict cross-account isolation on settled lookups and batch updates', () => {
    const scopeA = { serverId: 'srv-1', sessionName: 'deck_shared_brain', accountUserId: 'acc-a' };
    const scopeB = { serverId: 'srv-1', sessionName: 'deck_shared_brain', accountUserId: 'acc-b' };
    const cacheKey = 'srv-1:deck_shared_brain';

    savePendingOptimisticCommand(cacheKey, scopeB, 'same-cmd', makePendingUserEvent('same-cmd', 'from B', 1, scopeB));
    recordSettledPendingOptimisticCommandsBatch(cacheKey, [
      { scope: scopeA, commandId: 'same-cmd', outcome: 'echo' },
    ]);

    expect(getPersistedPendingSettledOutcome(cacheKey, scopeA, 'same-cmd')).toBe('echo');
    expect(getPersistedPendingSettledOutcome(cacheKey, scopeB, 'same-cmd')).toBeUndefined();
    expect(hasPendingOptimisticCommand(cacheKey, scopeB, 'same-cmd')).toBe(true);
  });

  it('performs 0 settled writes for 100 historical messages & foreign live echo, and 1 write for 10 tracked messages even on cold >64 legacy key', async () => {
    const scope = { serverId: 'srv', sessionName: 'deck_test_brain', accountUserId: 'acc-1' };
    const cacheKey = 'srv:deck_test_brain';
    const settledKey = `${PENDING_SETTLED_STORAGE_PREFIX}${cacheKey}`;
    window.localStorage.setItem(settledKey, JSON.stringify(
      Array.from({ length: 200 }, (_, i) => ({
        key: `${JSON.stringify(['', 'acc-1', 'srv', 'deck_test_brain'])}\0old-${i}`,
        outcome: 'echo',
      })),
    ));
    resetPendingOptimisticMemoryForTests();

    let handler: ((msg: ServerMessage) => void) | null = null;
    const hookRef: { current: UseTimelineResult | null } = { current: null };
    const ws: WsClient = {
      connected: true,
      getAccountUserId: () => 'acc-1',
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: vi.fn(() => 'history-req'),
      sendSessionCommand: vi.fn(() => undefined),
      send: vi.fn(() => undefined),
    } as unknown as WsClient;

    function Probe() {
      const result = useTimeline('deck_test_brain', ws, 'srv');
      useEffect(() => {
        hookRef.current = result;
      });
      return null;
    }

    render(h(Probe, {}));
    await act(async () => { await Promise.resolve(); });

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const historical = Array.from({ length: 100 }, (_, i) =>
      makeAuthoritativeUserEvent(`hist-${i}`, `historical ${i}`, 1_000 + i, 'deck_test_brain'),
    );

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName: 'deck_test_brain',
        events: historical,
        requestId: 'history-req',
      } as unknown as ServerMessage);
    });
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(0);

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.EVENT,
        event: makeAuthoritativeUserEvent('foreign-live-cmd', 'from another device', 2_000, 'deck_test_brain'),
      } as unknown as ServerMessage);
    });
    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(0);

    const trackedEchoes: TimelineEvent[] = [];
    for (let i = 0; i < 10; i += 1) {
      const cmdId = `tracked-${i}`;
      savePendingOptimisticCommand(cacheKey, scope, cmdId, makePendingUserEvent(cmdId, `mine ${i}`, 3_000 + i, scope), { ws });
      trackedEchoes.push(makeAuthoritativeUserEvent(cmdId, `mine ${i}`, 4_000 + i, 'deck_test_brain'));
    }
    setItemSpy.mockClear();

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName: 'deck_test_brain',
        events: trackedEchoes,
        requestId: 'history-req-2',
      } as unknown as ServerMessage);
    });

    expect(countPrefixWrites(setItemSpy, PENDING_SETTLED_STORAGE_PREFIX)).toBe(1);
    expect(countPrefixWrites(setItemSpy, PENDING_OPTIMISTIC_PREFIX)).toBe(0);
    const compacted = JSON.parse(window.localStorage.getItem(settledKey)!) as Array<{ key: string }>;
    expect(compacted).toHaveLength(64);
    expect(getPersistedPendingSettledOutcome(cacheKey, scope, 'tracked-0', ws)).toBe('echo');
    expect(getPersistedPendingSettledOutcome(cacheKey, scope, 'tracked-9', ws)).toBe('echo');
  });

  it('reclaims safe pending-settled keys after frame/file/timeline caches under quota without touching pending-optimistic or pending snapshot guards', () => {
    const storage = new QuotaFakeStorage();
    const frameKey = `${TERMINAL_FRAME_STORAGE_PREFIX}s1`;
    const fileKey = `${FILE_BROWSER_SNAPSHOT_KEY_PREFIX}:cwd:1:0:srv`;
    const timelineKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-other:old`;
    const settledOtherKey = `${PENDING_SETTLED_STORAGE_PREFIX}srv-other:old`;
    const settledGuardedKey = `${PENDING_SETTLED_STORAGE_PREFIX}srv-guarded:cur`;
    const settledActiveKey = `${PENDING_SETTLED_STORAGE_PREFIX}srv-active:cur`;
    const pendingActiveKey = `${PENDING_OPTIMISTIC_PREFIX}srv-active:cur`;

    storage.setItem(frameKey, 'f'.repeat(40));
    storage.setItem(fileKey, 'b'.repeat(40));
    storage.setItem(timelineKey, JSON.stringify([{ ts: 1, text: 't'.repeat(40) }]));
    const guardedSnapshotKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-guarded:cur`;
    storage.setItem(
      guardedSnapshotKey,
      JSON.stringify([makePendingUserEvent('cmd-g', 'pending', 100, { serverId: 'srv-guarded', sessionName: 'cur' })]),
    );
    storage.setItem(settledGuardedKey, JSON.stringify([{ key: 'kg', outcome: 'accepted' }]));
    storage.setItem(settledOtherKey, JSON.stringify([{ key: 'k1', outcome: 'echo' }]));
    storage.setItem(settledActiveKey, JSON.stringify([{ key: 'k2', outcome: 'echo' }]));
    storage.setItem(pendingActiveKey, 'ACTIVE-UNSENT-QUEUE');

    const totalLen = Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i)!)?.length ?? 0)
      .reduce((a, b) => a + b, 0);
    storage.maxTotalLength = totalLen;

    const needed = 40 + 40 + storage.getItem(timelineKey)!.length + storage.getItem(guardedSnapshotKey)!.length + 10;
    expect(writeCriticalStorageItemDetailed(storage, 'rcc_session_srv-active', 'x'.repeat(needed), {
      preferredServerId: 'srv-active',
    })).toBe('ok');

    expect(storage.getItem(frameKey)).toBeNull();
    expect(storage.getItem(fileKey)).toBeNull();
    expect(storage.getItem(timelineKey)).toBeNull();
    expect(storage.getItem(settledOtherKey)).toBeNull();
    expect(storage.getItem(settledGuardedKey)).not.toBeNull();
    expect(storage.getItem(settledActiveKey)).not.toBeNull();
    expect(storage.getItem(pendingActiveKey)).toBe('ACTIVE-UNSENT-QUEUE');
  });

  it('safeLocalStorageSetItem reclaims only unguarded pending-settled keys while protecting snapshots, pending snapshots, and pending-optimistic', () => {
    const storage = new QuotaFakeStorage();
    const original = window.localStorage;
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
    try {
      const timelineKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv:keep`;
      const guardedTimelineKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv:guarded`;
      const settledSafeKey = `${PENDING_SETTLED_STORAGE_PREFIX}srv:stale`;
      const settledGuardedKey = `${PENDING_SETTLED_STORAGE_PREFIX}srv:guarded`;
      const pendingKey = `${PENDING_OPTIMISTIC_PREFIX}srv:unsent`;
      storage.setItem(timelineKey, JSON.stringify([{ ts: 1, text: 'keep' }]));
      storage.setItem(
        guardedTimelineKey,
        JSON.stringify([makePendingUserEvent('cmd-p', 'still pending', 1, { serverId: 'srv', sessionName: 'guarded' })]),
      );
      storage.setItem(settledSafeKey, JSON.stringify([{ key: 'k1', outcome: 'echo' }]));
      storage.setItem(settledGuardedKey, JSON.stringify([{ key: 'k2', outcome: 'accepted' }]));
      storage.setItem(pendingKey, 'UNSENT');
      storage.maxTotalLength = Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i)!)?.length ?? 0)
        .reduce((a, b) => a + b, 0);

      expect(safeLocalStorageSetItem('rcc_pref', 'v'.repeat(20))).toBe(true);
      expect(storage.getItem(settledSafeKey)).toBeNull();
      expect(storage.getItem(settledGuardedKey)).not.toBeNull();
      expect(storage.getItem(timelineKey)).not.toBeNull();
      expect(storage.getItem(guardedTimelineKey)).not.toBeNull();
      expect(storage.getItem(pendingKey)).toBe('UNSENT');
    } finally {
      Object.defineProperty(window, 'localStorage', { value: original, configurable: true });
    }
  });
});
