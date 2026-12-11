import { describe, expect, it } from 'vitest';
import {
  MAX_REMEMBERED_SERVER_SESSIONS,
  SERVER_SESSION_INDEX_STORAGE_KEY,
  clearServerTabState,
  readLastRememberedServerId,
  readServerSession,
  serverSessionStorageKey,
  sharedServerSessionMemoryKey,
  writeServerSession,
} from '../src/server-tab-state.js';
import { TIMELINE_SNAPSHOT_STORAGE_PREFIX } from '../src/local-storage-quota.js';

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  throwOn: Set<'get' | 'set' | 'remove'> = new Set();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null {
    if (this.throwOn.has('get')) throw new DOMException('denied', 'SecurityError');
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null; }
  removeItem(key: string): void {
    if (this.throwOn.has('remove')) throw new DOMException('denied', 'SecurityError');
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    if (this.throwOn.has('set')) throw new DOMException('quota', 'QuotaExceededError');
    this.map.set(key, value);
  }
  keys(): string[] { return [...this.map.keys()]; }
}

describe('server tab state', () => {
  it('remembers one tab per server, independently', () => {
    const storage = new MemoryStorage();
    writeServerSession('srv-a', 'deck_a_notes', storage);
    writeServerSession('srv-b', 'deck_b_ops', storage);
    expect(readServerSession('srv-a', storage)).toBe('deck_a_notes');
    expect(readServerSession('srv-b', storage)).toBe('deck_b_ops');
    expect(readServerSession('srv-c', storage)).toBeNull();
  });

  it('keys by the encoded server id so ids with special characters never collide', () => {
    const storage = new MemoryStorage();
    writeServerSession('a/b', 'one', storage);
    writeServerSession('a%2Fb', 'two', storage);
    expect(readServerSession('a/b', storage)).toBe('one');
    expect(readServerSession('a%2Fb', storage)).toBe('two');
    expect(serverSessionStorageKey('a/b')).toBe('rcc_session_a%2Fb');
  });

  it('still reads the pre-scoped legacy key written by older builds', () => {
    const storage = new MemoryStorage();
    storage.setItem('rcc_session_srv-legacy', 'deck_legacy_brain');
    expect(readServerSession('srv-legacy', storage)).toBe('deck_legacy_brain');
  });

  it('tracks the most recently remembered server first (the "last server")', () => {
    const storage = new MemoryStorage();
    expect(readLastRememberedServerId(storage)).toBeNull();
    writeServerSession('srv-a', 'a1', storage);
    writeServerSession('srv-b', 'b1', storage);
    expect(readLastRememberedServerId(storage)).toBe('srv-b');
    writeServerSession('srv-a', 'a2', storage);
    expect(readLastRememberedServerId(storage)).toBe('srv-a');
    expect(JSON.parse(storage.getItem(SERVER_SESSION_INDEX_STORAGE_KEY)!)).toEqual(['srv-a', 'srv-b']);
  });

  it('forgets a server explicitly and drops it from the index', () => {
    const storage = new MemoryStorage();
    writeServerSession('srv-a', 'a1', storage);
    writeServerSession('srv-b', 'b1', storage);
    writeServerSession('srv-b', null, storage);
    expect(readServerSession('srv-b', storage)).toBeNull();
    expect(readLastRememberedServerId(storage)).toBe('srv-a');
  });

  it('keeps storage bounded: the least recently used snapshot is evicted past the cap', () => {
    const storage = new MemoryStorage();
    const total = MAX_REMEMBERED_SERVER_SESSIONS + 10;
    for (let i = 0; i < total; i += 1) writeServerSession(`srv-${i}`, `deck_${i}_brain`, storage);

    const snapshotKeys = storage.keys().filter((key) => key.startsWith('rcc_session_srv-'));
    expect(snapshotKeys).toHaveLength(MAX_REMEMBERED_SERVER_SESSIONS);
    expect(readServerSession('srv-0', storage)).toBeNull(); // oldest evicted
    expect(readServerSession('srv-9', storage)).toBeNull();
    expect(readServerSession('srv-10', storage)).toBe('deck_10_brain');
    expect(readServerSession(`srv-${total - 1}`, storage)).toBe(`deck_${total - 1}_brain`);
    expect(JSON.parse(storage.getItem(SERVER_SESSION_INDEX_STORAGE_KEY)!)).toHaveLength(MAX_REMEMBERED_SERVER_SESSIONS);
  });

  it('refreshing a server moves it to the front so an actively used server is never the one evicted', () => {
    const storage = new MemoryStorage();
    for (let i = 0; i < MAX_REMEMBERED_SERVER_SESSIONS; i += 1) writeServerSession(`srv-${i}`, `t${i}`, storage);
    writeServerSession('srv-0', 'still-used', storage); // oldest, but used again
    writeServerSession('srv-new', 'fresh', storage); // pushes one out

    expect(readServerSession('srv-0', storage)).toBe('still-used');
    expect(readServerSession('srv-1', storage)).toBeNull();
  });

  it('survives a corrupt or hostile index without throwing or losing the snapshot being written', () => {
    for (const corrupt of ['not json', '{"a":1}', '[1,2,{"x":1}]', 'null', '"str"']) {
      const storage = new MemoryStorage();
      storage.setItem(SERVER_SESSION_INDEX_STORAGE_KEY, corrupt);
      expect(() => writeServerSession('srv-a', 'deck_a', storage)).not.toThrow();
      expect(readServerSession('srv-a', storage)).toBe('deck_a');
      expect(readLastRememberedServerId(storage)).toBe('srv-a');
    }
  });

  it('never throws when storage is unavailable or full, and reads as nothing remembered', () => {
    const storage = new MemoryStorage();
    writeServerSession('srv-a', 'deck_a', storage);
    storage.throwOn = new Set(['get', 'set', 'remove']);
    expect(() => writeServerSession('srv-a', 'deck_b', storage)).not.toThrow();
    expect(() => writeServerSession('srv-a', null, storage)).not.toThrow();
    expect(readServerSession('srv-a', storage)).toBeNull();
    expect(readLastRememberedServerId(storage)).toBeNull();
  });

  it('ignores oversized values and ids instead of storing them', () => {
    const storage = new MemoryStorage();
    writeServerSession('srv-a', 'x'.repeat(1_025), storage);
    expect(readServerSession('srv-a', storage)).toBeNull();
    writeServerSession('s'.repeat(513), 'deck_a', storage);
    expect(storage.keys()).toEqual([]);
  });

  it('does nothing for an empty server id', () => {
    const storage = new MemoryStorage();
    writeServerSession('', 'deck_a', storage);
    expect(readServerSession('', storage)).toBeNull();
    expect(storage.keys()).toEqual([]);
  });

  it('reclaims stale timeline snapshots to persist updated tabs when localStorage hits quota', () => {
    class QuotaStorage extends MemoryStorage {
      maxTotalLength = Number.POSITIVE_INFINITY;
      override setItem(key: string, value: string): void {
        const prev = this.getItem(key)?.length ?? 0;
        const total = this.keys().reduce((sum, k) => sum + (this.getItem(k)?.length ?? 0), 0);
        if (total - prev + value.length > this.maxTotalLength) {
          throw new DOMException('quota', 'QuotaExceededError');
        }
        super.setItem(key, value);
      }
    }
    const storage = new QuotaStorage();
    storage.setItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-other:old`, JSON.stringify([{ ts: 1, text: 'x'.repeat(120) }]));
    storage.setItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-124:tab`, JSON.stringify([{ ts: 5, text: 'keep' }]));
    storage.setItem(serverSessionStorageKey('srv-124'), 'welcome');
    storage.setItem(SERVER_SESSION_INDEX_STORAGE_KEY, JSON.stringify(['srv-124']));
    storage.maxTotalLength = storage.keys().reduce((sum, k) => sum + (storage.getItem(k)?.length ?? 0), 0);

    // Writing a longer session name overflows without reclaim, so writeServerSession reclaims srv-other:old and persists hotwave.
    writeServerSession('srv-124', 'deck_hotwave_brain', storage);
    expect(readServerSession('srv-124', storage)).toBe('deck_hotwave_brain');
    expect(storage.getItem(serverSessionStorageKey('srv-124'))).toBe('deck_hotwave_brain');
    expect(storage.getItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-other:old`)).toBeNull();
    expect(storage.getItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-124:tab`)).not.toBeNull();
  });

  it('uses per-storage in-memory fallback when writes stay quota-rejected while storage remains readable, and clears on forget/logout', () => {
    const storage = new MemoryStorage();
    writeServerSession('srv-124', 'welcome', storage);
    writeServerSession('srv-108', 'control-center', storage);

    // Subsequent writes reject with QuotaExceededError even without reclaimable keys
    storage.throwOn = new Set(['set']);
    writeServerSession('srv-124', 'hotwave', storage);
    writeServerSession('srv-108', 'materials_prod_rules', storage);
    expect(readServerSession('srv-124', storage)).toBe('hotwave');
    expect(readServerSession('srv-108', storage)).toBe('materials_prod_rules');
    expect(readLastRememberedServerId(storage)).toBe('srv-108');

    // Forgetting one server clears its fallback without leaking old disk value
    writeServerSession('srv-124', null, storage);
    expect(readServerSession('srv-124', storage)).toBeNull();
    expect(readLastRememberedServerId(storage)).toBe('srv-108');

    // Logout clears both durable storage and in-memory fallback
    storage.throwOn = new Set();
    clearServerTabState(storage);
    expect(readServerSession('srv-108', storage)).toBeNull();
    expect(readLastRememberedServerId(storage)).toBeNull();
  });

  it('never builds an in-memory fallback on readable-but-SecurityError writes, heals on quota recovery, and isolates legacy vs encoded server ids on forget', () => {
    class ConfigurableWriteErrorStorage extends MemoryStorage {
      setErrorName: 'QuotaExceededError' | 'SecurityError' | null = null;
      override setItem(key: string, value: string): void {
        if (this.setErrorName) {
          throw new DOMException(this.setErrorName, this.setErrorName);
        }
        super.setItem(key, value);
      }
    }

    const storage = new ConfigurableWriteErrorStorage();
    writeServerSession('srv-1', 'deck_before', storage);

    // Storage remains readable (getItem works), but setItem throws SecurityError -> MUST NOT populate fallback!
    storage.setErrorName = 'SecurityError';
    writeServerSession('srv-1', 'deck_denied_write', storage);
    expect(readServerSession('srv-1', storage)).toBe('deck_before');

    // Switch to QuotaExceededError -> readable quota failure populates fallback, then recovery persists durably
    storage.setErrorName = 'QuotaExceededError';
    writeServerSession('srv-1', 'deck_quota_fallback', storage);
    expect(readServerSession('srv-1', storage)).toBe('deck_quota_fallback');
    storage.setErrorName = null;
    writeServerSession('srv-1', 'deck_recovered', storage);
    expect(readServerSession('srv-1', storage)).toBe('deck_recovered');
    expect(storage.getItem(serverSessionStorageKey('srv-1'))).toBe('deck_recovered');

    // Legacy unencoded key cleanup + adjacent encoded ID isolation:
    // 'a/b' encodes to 'rcc_session_a%2Fb'; forgetting 'a%2Fb' MUST NOT delete 'rcc_session_a%2Fb',
    // while forgetting 'a/b' clears its unencoded legacy 'rcc_session_a/b' key cleanly.
    const iso = new MemoryStorage();
    iso.setItem('rcc_session_a/b', 'legacy_slash');
    expect(readServerSession('a/b', iso)).toBe('legacy_slash');
    writeServerSession('a/b', null, iso);
    expect(readServerSession('a/b', iso)).toBeNull();
    expect(iso.getItem('rcc_session_a/b')).toBeNull();

    writeServerSession('a/b', 'tab_slash', iso);
    writeServerSession('a%2Fb', 'tab_encoded', iso);
    writeServerSession('a%2Fb', null, iso);
    expect(readServerSession('a%2Fb', iso)).toBeNull();
    expect(readServerSession('a/b', iso)).toBe('tab_slash');
  });

  it('keeps shared:<serverId> keys disjoint from owned serverId keys', () => {
    const storage = new MemoryStorage();
    const sharedKey = sharedServerSessionMemoryKey('vm-124-pub');
    expect(sharedKey).toBe('shared:vm-124-pub');
    expect(serverSessionStorageKey(sharedKey)).not.toBe(serverSessionStorageKey('vm-124-pub'));

    writeServerSession('vm-124-pub', 'deck_owner_tab', storage);
    writeServerSession(sharedKey, 'deck_shared_tab', storage);
    expect(readServerSession('vm-124-pub', storage)).toBe('deck_owner_tab');
    expect(readServerSession(sharedKey, storage)).toBe('deck_shared_tab');

    writeServerSession(sharedKey, null, storage);
    expect(readServerSession(sharedKey, storage)).toBeNull();
    expect(readServerSession('vm-124-pub', storage)).toBe('deck_owner_tab');
  });
});
