import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FILE_BROWSER_SNAPSHOT_KEY_PREFIX,
  MAX_LOCAL_TIMELINE_SNAPSHOT_COUNT,
  TIMELINE_SNAPSHOT_STORAGE_PREFIX,
  pruneOverflowTimelineSnapshots,
  safeSessionStorageGetItem,
  safeSessionStorageSetItem,
  safeLocalStorageSetItem,
  writeCriticalStorageItem,
  writeCriticalStorageItemDetailed,
} from '../src/local-storage-quota.js';

class FakeStorage implements Storage {
  private readonly store = new Map<string, string>();
  setCalls = 0;
  alwaysThrow = false;
  throwFirstQuota = false;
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
    this.setCalls += 1;
    if (this.alwaysThrow || (this.throwFirstQuota && this.setCalls === 1)) {
      throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
    }
    const previousLength = this.store.get(key)?.length ?? 0;
    const totalLength = Array.from(this.store.values()).reduce((sum, item) => sum + item.length, 0);
    if (totalLength - previousLength + value.length > this.maxTotalLength) {
      throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
    }
    this.store.set(key, value);
  }
}

describe('safeLocalStorageSetItem', () => {
  let originalLocalStorage: Storage;

  beforeEach(() => {
    originalLocalStorage = window.localStorage;
  });

  afterEach(() => {
    Object.defineProperty(window, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
    });
    originalLocalStorage.clear();
  });

  function installFakeStorage(storage: FakeStorage): void {
    Object.defineProperty(window, 'localStorage', {
      value: storage,
      configurable: true,
    });
  }

  it('evicts only the minimum lower-priority cache entries needed for a quota-limited write', () => {
    const storage = new FakeStorage();
    storage.setItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}server:session`, 'x'.repeat(100));
    storage.setItem(`${FILE_BROWSER_SNAPSHOT_KEY_PREFIX}:cwd:1:0:server`, 'y'.repeat(50));
    storage.setItem('rcc_auth', 'keep');
    storage.setCalls = 0;
    storage.throwFirstQuota = true;
    installFakeStorage(storage);

    expect(safeLocalStorageSetItem('rcc_open_subs_deck_main', '["sub-1","sub-2"]')).toBe(true);

    expect(storage.getItem('rcc_open_subs_deck_main')).toBe('["sub-1","sub-2"]');
    expect(storage.getItem('rcc_auth')).toBe('keep');
    // Timeline is the synchronous chat first-paint source, so the cheaper file
    // browser snapshot goes first and a successful retry stops immediately.
    expect(storage.getItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}server:session`)).toBe('x'.repeat(100));
    expect(storage.getItem(`${FILE_BROWSER_SNAPSHOT_KEY_PREFIX}:cwd:1:0:server`)).toBeNull();
  });

  it('never evicts another chat window snapshot to satisfy an unrelated write', () => {
    const storage = new FakeStorage();
    const snapshot = (ts: number, padding: number): string => JSON.stringify([{ ts, text: 'x'.repeat(padding) }]);
    const oldestKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}server:oldest`;
    const middleKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}server:middle`;
    const newestKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}server:newest`;
    storage.setItem(oldestKey, snapshot(1, 60));
    storage.setItem(middleKey, snapshot(2, 60));
    storage.setItem(newestKey, snapshot(3, 60));
    const existingLength = [oldestKey, middleKey, newestKey]
      .reduce((sum, key) => sum + (storage.getItem(key)?.length ?? 0), 0);
    storage.maxTotalLength = existingLength + 10;
    installFakeStorage(storage);

    expect(safeLocalStorageSetItem('rcc_session', 'new-session-value')).toBe(false);

    expect(storage.getItem(oldestKey)).not.toBeNull();
    expect(storage.getItem(middleKey)).not.toBeNull();
    expect(storage.getItem(newestKey)).not.toBeNull();
    expect(storage.getItem('rcc_session')).toBeNull();
  });

  it('preserves the current and peer window snapshots when refreshing the current one exceeds quota', () => {
    const storage = new FakeStorage();
    const currentKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}server:current`;
    const peerKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}server:peer`;
    storage.setItem(currentKey, 'current-old');
    storage.setItem(peerKey, 'peer-history');
    storage.maxTotalLength = 'current-old'.length + 'peer-history'.length;
    installFakeStorage(storage);

    expect(safeLocalStorageSetItem(currentKey, 'current-new-and-larger', {
      clearOwnTimelineSnapshotOnFailure: true,
    })).toBe(false);
    expect(storage.getItem(currentKey)).toBeNull();
    expect(storage.getItem(peerKey)).toBe('peer-history');
  });

  it('does not evict another window file cache for a timeline write', () => {
    const storage = new FakeStorage();
    const timelineKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}server:current`;
    const fileKey = `${FILE_BROWSER_SNAPSHOT_KEY_PREFIX}:cwd:1:0:server`;
    storage.setItem(fileKey, 'peer-file-window');
    storage.maxTotalLength = 'peer-file-window'.length;
    installFakeStorage(storage);

    expect(safeLocalStorageSetItem(timelineKey, 'timeline', {
      clearOwnTimelineSnapshotOnFailure: true,
    })).toBe(false);
    expect(storage.getItem(timelineKey)).toBeNull();
    expect(storage.getItem(fileKey)).toBe('peer-file-window');
  });

  it('returns false without throwing when storage is still unavailable', () => {
    const storage = new FakeStorage();
    storage.alwaysThrow = true;
    installFakeStorage(storage);

    expect(() => safeLocalStorageSetItem('rcc_open_subs_deck_main', '["sub-1"]')).not.toThrow();
    expect(safeLocalStorageSetItem('rcc_open_subs_deck_main', '["sub-1"]')).toBe(false);
  });
});

describe('safeSessionStorageSetItem', () => {
  let originalSessionStorage: Storage;

  beforeEach(() => { originalSessionStorage = window.sessionStorage; });
  afterEach(() => {
    Object.defineProperty(window, 'sessionStorage', { value: originalSessionStorage, configurable: true });
    originalSessionStorage.clear();
  });

  it('bounds an oversized draft after a quota failure without touching peer sessions', () => {
    const storage = new FakeStorage();
    storage.maxTotalLength = 80;
    storage.setItem('rcc_draft_session:peer', 'peer draft');
    Object.defineProperty(window, 'sessionStorage', { value: storage, configurable: true });

    expect(safeSessionStorageSetItem('rcc_draft_session:current', 'x'.repeat(200), 32)).toBe(true);
    expect(storage.getItem('rcc_draft_session:current')).toBe('x'.repeat(32));
    expect(storage.getItem('rcc_draft_session:peer')).toBe('peer draft');
  });

  it('bounds an oversized draft even when the initial write has ample quota', () => {
    const storage = new FakeStorage();
    Object.defineProperty(window, 'sessionStorage', { value: storage, configurable: true });

    expect(safeSessionStorageSetItem('rcc_draft_session:current', 'x'.repeat(200), 32)).toBe(true);
    expect(storage.getItem('rcc_draft_session:current')).toBe('x'.repeat(32));
  });

  it('returns false without throwing when session storage remains full', () => {
    const storage = new FakeStorage();
    storage.maxTotalLength = 0;
    Object.defineProperty(window, 'sessionStorage', { value: storage, configurable: true });

    expect(() => safeSessionStorageSetItem('rcc_draft_session:current', 'draft')).not.toThrow();
    expect(safeSessionStorageSetItem('rcc_draft_session:current', 'draft')).toBe(false);
    // The persisted write fails, but the current page retains a recoverable
    // bounded copy instead of dropping the draft during a tab switch.
    expect(safeSessionStorageGetItem('rcc_draft_session:current')).toBe('draft');
    expect(storage.getItem('rcc_draft_session:peer')).toBeNull();
  });

  it('does not resurrect a fallback after readable storage has no draft key', () => {
    const full = new FakeStorage();
    full.maxTotalLength = 0;
    Object.defineProperty(window, 'sessionStorage', { value: full, configurable: true });
    expect(safeSessionStorageSetItem('rcc_draft_session:stale', 'draft')).toBe(false);

    const fresh = new FakeStorage();
    Object.defineProperty(window, 'sessionStorage', { value: fresh, configurable: true });
    expect(safeSessionStorageGetItem('rcc_draft_session:stale')).toBeNull();
  });
});

describe('writeCriticalStorageItem & pruneOverflowTimelineSnapshots', () => {
  it('reclaims cheap caches first and then oldest non-preferred timeline snapshots on QuotaExceededError', () => {
    const storage = new FakeStorage();
    const snapshot = (ts: number, pad: number): string => JSON.stringify([{ ts, text: 'x'.repeat(pad) }]);
    const preferredKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-active:tab1`;
    const otherOldestKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-other:old`;
    const otherNewerKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-other:new`;
    const cheapFileKey = `${FILE_BROWSER_SNAPSHOT_KEY_PREFIX}:cwd:1:0:srv`;

    storage.setItem(preferredKey, snapshot(1, 50));
    storage.setItem(otherOldestKey, snapshot(2, 60));
    storage.setItem(otherNewerKey, snapshot(10, 60));
    storage.setItem(cheapFileKey, 'y'.repeat(40));

    const totalLen = [preferredKey, otherOldestKey, otherNewerKey, cheapFileKey]
      .reduce((sum, k) => sum + (storage.getItem(k)?.length ?? 0), 0);
    storage.maxTotalLength = totalLen;

    // Adding a critical key larger than cheapFileKey forces: cheapFileKey first, then otherOldestKey;
    // preferredKey and otherNewerKey must survive!
    expect(writeCriticalStorageItem(storage, 'rcc_session_srv-active', 'x'.repeat(70), {
      preferredServerId: 'srv-active',
    })).toBe(true);

    expect(storage.getItem('rcc_session_srv-active')).toBe('x'.repeat(70));
    expect(storage.getItem(cheapFileKey)).toBeNull();
    expect(storage.getItem(otherOldestKey)).toBeNull();
    expect(storage.getItem(otherNewerKey)).not.toBeNull();
    expect(storage.getItem(preferredKey)).not.toBeNull();
  });

  it('prunes overflowing timeline snapshots beyond MAX_LOCAL_TIMELINE_SNAPSHOT_COUNT while sparing active server', () => {
    const storage = new FakeStorage();
    for (let i = 0; i < MAX_LOCAL_TIMELINE_SNAPSHOT_COUNT + 2; i += 1) {
      const serverId = i === 0 ? 'srv-active' : `srv-${i}`;
      storage.setItem(
        `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}${serverId}:tab`,
        JSON.stringify([{ ts: i + 1, text: 'ok' }]),
      );
    }
    const retainKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-active:newtab`;
    pruneOverflowTimelineSnapshots(storage, retainKey, 20, 'srv-active');

    let remaining = 0;
    for (let i = 0; i < storage.length; i += 1) {
      if (storage.key(i)?.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX)) remaining += 1;
    }
    expect(remaining).toBeLessThanOrEqual(MAX_LOCAL_TIMELINE_SNAPSHOT_COUNT - 1);
    expect(storage.getItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-active:tab`)).not.toBeNull();
    expect(storage.getItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv-1:tab`)).toBeNull();
  });

  it('distinguishes ok, quota, and non-quota error statuses and never evicts session list cache', () => {
    const storage = new FakeStorage();
    storage.setItem('imcodes_session_list_cache_v1', '{"srv-1":{"updatedAt":1,"sessions":[]}}');
    storage.maxTotalLength = storage.getItem('imcodes_session_list_cache_v1')!.length;

    expect(writeCriticalStorageItemDetailed(storage, 'rcc_server', 'srv-1')).toBe('quota');
    expect(storage.getItem('imcodes_session_list_cache_v1')).not.toBeNull();

    const deniedStorage = {
      length: 0,
      key: () => null,
      getItem: () => null,
      removeItem: () => {},
      setItem: () => { throw new DOMException('denied', 'SecurityError'); },
    } as unknown as Storage;
    expect(writeCriticalStorageItemDetailed(deniedStorage, 'rcc_server', 'srv-1')).toBe('error');
  });
});
