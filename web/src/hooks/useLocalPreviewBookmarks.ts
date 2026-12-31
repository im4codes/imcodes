import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
  makeLocalPreviewBookmarkTargetKey,
  normalizeLocalPreviewBookmarkPath,
  normalizeLocalPreviewBookmarkStore,
  type LocalPreviewBookmark,
  type LocalPreviewBookmarkDeleteSelector,
  type LocalPreviewBookmarkStore,
} from '@shared/local-preview-bookmarks.js';
import { parseTcpTunnelPort } from '@shared/local-tcp-tunnel.js';
import { getExpectedUserId, onUserPrefChanged } from '../api.js';
import {
  deleteLocalPreviewBookmark,
  fetchLocalPreviewBookmarks,
  saveLocalPreviewBookmark,
  type LocalPreviewBookmarkSaveInput,
} from '../api/local-preview-bookmarks.js';
import { safeLocalStorageSetItem } from '../local-storage-quota.js';

const CACHE_KEY_PREFIX = 'imcodes_local_preview_bookmarks_v1:';

function readAccountId(): string {
  try {
    const id = getExpectedUserId?.();
    return typeof id === 'string' && id.trim() ? id.trim() : '';
  } catch {
    return '';
  }
}

function cacheKeyForAccount(accountId: string): string | null {
  if (!accountId) return null;
  return `${CACHE_KEY_PREFIX}${accountId}`;
}

function readCachedStore(accountId: string): LocalPreviewBookmarkStore | null {
  const key = cacheKeyForAccount(accountId);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return normalizeLocalPreviewBookmarkStore(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeCachedStore(accountId: string, store: LocalPreviewBookmarkStore): void {
  const key = cacheKeyForAccount(accountId);
  if (!key) return;
  try {
    safeLocalStorageSetItem(key, JSON.stringify(store));
  } catch {
    // Storage quota or privacy mode must never break runtime bookmarks.
  }
}

export function clearLocalPreviewBookmarksCache(accountId?: string | null): void {
  try {
    if (accountId) {
      localStorage.removeItem(`${CACHE_KEY_PREFIX}${accountId}`);
      return;
    }
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CACHE_KEY_PREFIX)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    // Ignore storage cleanup errors.
  }
}

export interface UseLocalPreviewBookmarksResult {
  bookmarks: LocalPreviewBookmark[];
  loading: boolean;
  saving: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  saveBookmark: (input: LocalPreviewBookmarkSaveInput) => Promise<LocalPreviewBookmark | null>;
  deleteBookmark: (selector: LocalPreviewBookmarkDeleteSelector) => Promise<boolean>;
  togglePin: (bookmark: LocalPreviewBookmark) => Promise<boolean>;
  findMatchingBookmark: (serverId: string, port: number | string, path: string) => LocalPreviewBookmark | undefined;
}

export function useLocalPreviewBookmarks(enabled = true): UseLocalPreviewBookmarksResult {
  const currentAccount = readAccountId();
  const initialCache = useMemo(
    () => (enabled ? readCachedStore(currentAccount) : null),
    [enabled, currentAccount],
  );

  const [bookmarks, setBookmarks] = useState<LocalPreviewBookmark[]>(() => initialCache?.items ?? []);
  const [loading, setLoading] = useState<boolean>(enabled && !initialCache);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accountRef = useRef(currentAccount);
  const revisionRef = useRef(initialCache?.revision ?? -1);
  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fetchSeqRef.current += 1;
    };
  }, []);

  const applyStore = useCallback((store: LocalPreviewBookmarkStore, accountId: string, force = false): boolean => {
    if (!mountedRef.current) return false;
    if (accountId !== accountRef.current) return false;
    if (!force && store.revision < revisionRef.current) return false;
    revisionRef.current = store.revision;
    setBookmarks(store.items);
    writeCachedStore(accountId, store);
    return true;
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!enabled) return;
    const reqAccount = readAccountId();
    if (reqAccount !== accountRef.current) {
      accountRef.current = reqAccount;
      revisionRef.current = -1;
      const nextCache = readCachedStore(reqAccount);
      setBookmarks(nextCache?.items ?? []);
      if (nextCache) revisionRef.current = nextCache.revision;
    }
    const seq = ++fetchSeqRef.current;
    setError(null);
    if (revisionRef.current < 0) setLoading(true);
    try {
      const res = await fetchLocalPreviewBookmarks(signal);
      if (signal?.aborted || !mountedRef.current || seq !== fetchSeqRef.current) return;
      if (readAccountId() !== reqAccount) return;
      const normalized = normalizeLocalPreviewBookmarkStore({
        version: 1,
        revision: res.revision,
        items: res.bookmarks,
      });
      applyStore(normalized, reqAccount);
    } catch (err) {
      if (signal?.aborted || !mountedRef.current || seq !== fetchSeqRef.current) return;
      const msg = err instanceof Error && err.message ? err.message : 'failed_to_load_bookmarks';
      setError(msg);
    } finally {
      if (!signal?.aborted && mountedRef.current && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [enabled, applyStore]);

  // Reset & reload when account changes.
  useEffect(() => {
    if (!enabled) return;
    if (currentAccount !== accountRef.current) {
      accountRef.current = currentAccount;
      const cached = readCachedStore(currentAccount);
      revisionRef.current = cached?.revision ?? -1;
      setBookmarks(cached?.items ?? []);
      setError(null);
    }
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [enabled, currentAccount, refresh]);

  // Live sync from `user_pref.changed` pushes (e.g. AI MCP save/delete or another device).
  useEffect(() => {
    if (!enabled || typeof onUserPrefChanged !== 'function') return;
    return onUserPrefChanged((key, value) => {
      if (key !== LOCAL_PREVIEW_BOOKMARKS_PREF_KEY) return;
      const activeAccount = readAccountId();
      if (activeAccount !== accountRef.current) return;
      const normalized = normalizeLocalPreviewBookmarkStore(value);
      applyStore(normalized, activeAccount);
    });
  }, [enabled, applyStore]);

  const saveBookmark = useCallback(async (input: LocalPreviewBookmarkSaveInput): Promise<LocalPreviewBookmark | null> => {
    const reqAccount = readAccountId();
    setSaving(true);
    setError(null);
    try {
      const res = await saveLocalPreviewBookmark(input);
      if (!mountedRef.current || readAccountId() !== reqAccount) return null;
      const normalized = normalizeLocalPreviewBookmarkStore({
        version: 1,
        revision: res.revision,
        items: res.bookmarks,
      });
      applyStore(normalized, reqAccount);
      return res.bookmark;
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error && err.message ? err.message : 'failed_to_save_bookmark');
      }
      return null;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [applyStore]);

  const deleteBookmark = useCallback(async (selector: LocalPreviewBookmarkDeleteSelector): Promise<boolean> => {
    const reqAccount = readAccountId();
    setSaving(true);
    setError(null);
    try {
      const res = await deleteLocalPreviewBookmark(selector);
      if (!mountedRef.current || readAccountId() !== reqAccount) return false;
      const normalized = normalizeLocalPreviewBookmarkStore({
        version: 1,
        revision: res.revision,
        items: res.bookmarks,
      });
      applyStore(normalized, reqAccount);
      return res.deleted;
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error && err.message ? err.message : 'failed_to_delete_bookmark');
      }
      return false;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [applyStore]);

  const togglePin = useCallback(async (bookmark: LocalPreviewBookmark): Promise<boolean> => {
    const updated = await saveBookmark({
      id: bookmark.id,
      serverId: bookmark.serverId,
      port: bookmark.port,
      path: bookmark.path,
      title: bookmark.title,
      pinned: !bookmark.pinned,
    });
    return updated !== null;
  }, [saveBookmark]);

  const bookmarksByTargetKey = useMemo(() => {
    const map = new Map<string, LocalPreviewBookmark>();
    for (const item of bookmarks) {
      map.set(makeLocalPreviewBookmarkTargetKey(item.serverId, item.port, item.path), item);
    }
    return map;
  }, [bookmarks]);

  const findMatchingBookmark = useCallback((
    serverId: string,
    port: number | string,
    path: string,
  ): LocalPreviewBookmark | undefined => {
    const parsedPort = parseTcpTunnelPort(port);
    if (!serverId || parsedPort === null) return undefined;
    const key = makeLocalPreviewBookmarkTargetKey(serverId, parsedPort, normalizeLocalPreviewBookmarkPath(path));
    return bookmarksByTargetKey.get(key);
  }, [bookmarksByTargetKey]);

  return {
    bookmarks,
    loading,
    saving,
    error,
    refresh: () => refresh(),
    saveBookmark,
    deleteBookmark,
    togglePin,
    findMatchingBookmark,
  };
}
