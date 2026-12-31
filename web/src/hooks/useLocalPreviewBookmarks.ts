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
  mapLocalPreviewBookmarkErrorCode,
  patchLocalPreviewBookmarkPin,
  saveLocalPreviewBookmark,
  type LocalPreviewBookmarkErrorCode,
  type LocalPreviewBookmarkSaveInput,
} from '../api/local-preview-bookmarks.js';
import {
  clearLocalPreviewBookmarksCache,
  readLocalPreviewBookmarksCache,
  writeLocalPreviewBookmarksCache,
} from '../local-preview-bookmarks-cache.js';

export { clearLocalPreviewBookmarksCache };

function readAccountId(): string {
  try {
    const id = getExpectedUserId?.();
    return typeof id === 'string' && id.trim() ? id.trim() : '';
  } catch {
    return '';
  }
}

export interface UseLocalPreviewBookmarksResult {
  bookmarks: LocalPreviewBookmark[];
  loading: boolean;
  saving: boolean;
  error: LocalPreviewBookmarkErrorCode | null;
  clearError: () => void;
  refresh: () => Promise<void>;
  saveBookmark: (input: LocalPreviewBookmarkSaveInput) => Promise<LocalPreviewBookmark | null>;
  deleteBookmark: (selector: LocalPreviewBookmarkDeleteSelector) => Promise<boolean>;
  togglePin: (bookmark: LocalPreviewBookmark) => Promise<boolean>;
  findMatchingBookmark: (serverId: string, port: number | string, path: string) => LocalPreviewBookmark | undefined;
}

export function useLocalPreviewBookmarks(enabled = true): UseLocalPreviewBookmarksResult {
  const [currentAccount, setCurrentAccount] = useState(() => readAccountId());
  const initialCache = useMemo(
    () => (enabled ? readLocalPreviewBookmarksCache(currentAccount) : null),
    [enabled, currentAccount],
  );

  const [bookmarks, setBookmarks] = useState<LocalPreviewBookmark[]>(() => initialCache?.items ?? []);
  const [loading, setLoading] = useState<boolean>(enabled && !initialCache);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<LocalPreviewBookmarkErrorCode | null>(null);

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

  const clearError = useCallback(() => {
    if (mountedRef.current) setError(null);
  }, []);

  const applyStore = useCallback((store: LocalPreviewBookmarkStore, accountId: string, force = false): boolean => {
    if (!mountedRef.current) return false;
    if (accountId !== accountRef.current) return false;
    if (!force && store.revision < revisionRef.current) return false;
    revisionRef.current = store.revision;
    setBookmarks(store.items);
    writeLocalPreviewBookmarksCache(accountId, store);
    return true;
  }, []);

  const switchAccountState = useCallback((nextAccount: string) => {
    const prevAccount = accountRef.current;
    if (prevAccount && prevAccount !== nextAccount) {
      clearLocalPreviewBookmarksCache(prevAccount);
    }
    accountRef.current = nextAccount;
    fetchSeqRef.current += 1;
    const cached = nextAccount ? readLocalPreviewBookmarksCache(nextAccount) : null;
    revisionRef.current = cached?.revision ?? -1;
    if (mountedRef.current) {
      setBookmarks(cached?.items ?? []);
      setError(null);
      setLoading(enabled && Boolean(nextAccount) && !cached);
      setCurrentAccount(nextAccount);
    }
  }, [enabled]);

  const refresh = useCallback(async (signal?: AbortSignal, options?: { preserveError?: boolean }) => {
    if (!enabled) return;
    const reqAccount = readAccountId();
    if (reqAccount !== accountRef.current) {
      switchAccountState(reqAccount);
    }
    const seq = ++fetchSeqRef.current;
    if (!options?.preserveError) setError(null);
    if (revisionRef.current < 0) setLoading(true);
    try {
      const res = await fetchLocalPreviewBookmarks(signal);
      if (signal?.aborted || !mountedRef.current || seq !== fetchSeqRef.current) return;
      if (readAccountId() !== reqAccount || accountRef.current !== reqAccount) return;
      const normalized = normalizeLocalPreviewBookmarkStore({
        version: 1,
        revision: res.revision,
        items: res.bookmarks,
      });
      applyStore(normalized, reqAccount);
    } catch (err) {
      if (signal?.aborted || !mountedRef.current || seq !== fetchSeqRef.current) return;
      if (readAccountId() !== reqAccount || accountRef.current !== reqAccount) return;
      setError(mapLocalPreviewBookmarkErrorCode(err, 'load_failed'));
    } finally {
      if (!signal?.aborted && mountedRef.current && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [enabled, applyStore, switchAccountState]);

  // Listen to explicit account-changed / logout events so departed account cache
  // and in-flight requests are invalidated immediately.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onAccountChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ userId?: string | null }>).detail;
      const nextAccount = typeof detail?.userId === 'string' && detail.userId.trim()
        ? detail.userId.trim()
        : readAccountId();
      if (!nextAccount) {
        clearLocalPreviewBookmarksCache(accountRef.current || undefined);
      }
      switchAccountState(nextAccount);
    };
    window.addEventListener('imcodes:account-changed', onAccountChanged);
    return () => window.removeEventListener('imcodes:account-changed', onAccountChanged);
  }, [switchAccountState]);

  // Reload whenever active account changes (including mount).
  useEffect(() => {
    if (!enabled) return;
    const liveAccount = readAccountId();
    if (liveAccount !== accountRef.current) {
      switchAccountState(liveAccount);
    }
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [enabled, currentAccount, refresh, switchAccountState]);

  // Live sync from `user_pref.changed` pushes (e.g. AI MCP save/delete or another device).
  useEffect(() => {
    if (!enabled || typeof onUserPrefChanged !== 'function') return;
    return onUserPrefChanged((key, value) => {
      if (key !== LOCAL_PREVIEW_BOOKMARKS_PREF_KEY) return;
      const activeAccount = readAccountId();
      if (!activeAccount || activeAccount !== accountRef.current) return;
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
      if (!mountedRef.current || readAccountId() !== reqAccount || accountRef.current !== reqAccount) return null;
      const normalized = normalizeLocalPreviewBookmarkStore({
        version: 1,
        revision: res.revision,
        items: res.bookmarks,
      });
      applyStore(normalized, reqAccount);
      return res.bookmark;
    } catch (err) {
      if (mountedRef.current && readAccountId() === reqAccount && accountRef.current === reqAccount) {
        const code = mapLocalPreviewBookmarkErrorCode(err, 'save_failed');
        setError(code);
        if (code === 'not_found' || code === 'conflict') {
          void refresh(undefined, { preserveError: true });
        }
      }
      return null;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [applyStore, refresh]);

  const deleteBookmark = useCallback(async (selector: LocalPreviewBookmarkDeleteSelector): Promise<boolean> => {
    const reqAccount = readAccountId();
    setSaving(true);
    setError(null);
    try {
      const res = await deleteLocalPreviewBookmark(selector);
      if (!mountedRef.current || readAccountId() !== reqAccount || accountRef.current !== reqAccount) return false;
      const normalized = normalizeLocalPreviewBookmarkStore({
        version: 1,
        revision: res.revision,
        items: res.bookmarks,
      });
      applyStore(normalized, reqAccount);
      return res.deleted;
    } catch (err) {
      if (mountedRef.current && readAccountId() === reqAccount && accountRef.current === reqAccount) {
        setError(mapLocalPreviewBookmarkErrorCode(err, 'delete_failed'));
      }
      return false;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [applyStore]);

  const togglePin = useCallback(async (bookmark: LocalPreviewBookmark): Promise<boolean> => {
    const reqAccount = readAccountId();
    setSaving(true);
    setError(null);
    try {
      const res = await patchLocalPreviewBookmarkPin(bookmark.id, !bookmark.pinned);
      if (!mountedRef.current || readAccountId() !== reqAccount || accountRef.current !== reqAccount) return false;
      const normalized = normalizeLocalPreviewBookmarkStore({
        version: 1,
        revision: res.revision,
        items: res.bookmarks,
      });
      applyStore(normalized, reqAccount);
      return true;
    } catch (err) {
      if (mountedRef.current && readAccountId() === reqAccount && accountRef.current === reqAccount) {
        const code = mapLocalPreviewBookmarkErrorCode(err, 'save_failed');
        setError(code);
        if (code === 'not_found') {
          void refresh(undefined, { preserveError: true });
        }
      }
      return false;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [applyStore, refresh]);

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
    clearError,
    refresh: () => refresh(),
    saveBookmark,
    deleteBookmark,
    togglePin,
    findMatchingBookmark,
  };
}
