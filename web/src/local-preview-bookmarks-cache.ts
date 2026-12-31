import {
  normalizeLocalPreviewBookmarkStore,
  type LocalPreviewBookmarkStore,
} from '@shared/local-preview-bookmarks.js';
import { safeLocalStorageSetItem } from './local-storage-quota.js';

export const LOCAL_PREVIEW_BOOKMARKS_CACHE_PREFIX = 'imcodes_local_preview_bookmarks_v1:';

function cacheKeyForAccount(accountId: string): string | null {
  const clean = typeof accountId === 'string' ? accountId.trim() : '';
  return clean ? `${LOCAL_PREVIEW_BOOKMARKS_CACHE_PREFIX}${clean}` : null;
}

export function readLocalPreviewBookmarksCache(accountId: string): LocalPreviewBookmarkStore | null {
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

export function writeLocalPreviewBookmarksCache(accountId: string, store: LocalPreviewBookmarkStore): void {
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
    if (accountId && accountId.trim()) {
      localStorage.removeItem(`${LOCAL_PREVIEW_BOOKMARKS_CACHE_PREFIX}${accountId.trim()}`);
      return;
    }
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LOCAL_PREVIEW_BOOKMARKS_CACHE_PREFIX)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    // Ignore storage cleanup errors.
  }
}
