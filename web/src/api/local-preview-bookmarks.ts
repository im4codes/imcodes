import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  normalizeLocalPreviewBookmarkStore,
  type LocalPreviewBookmark,
  type LocalPreviewBookmarkDeleteSelector,
  type LocalPreviewBookmarkStore,
} from '@shared/local-preview-bookmarks.js';
import { apiFetch } from '../api.js';

export interface LocalPreviewBookmarksFetchResponse {
  bookmarks: LocalPreviewBookmark[];
  revision: number;
}

export interface LocalPreviewBookmarkSaveInput {
  id?: string;
  title?: string;
  serverId: string;
  port: number | string;
  path?: string;
  pinned?: boolean;
}

export interface LocalPreviewBookmarkSaveResponse {
  bookmark: LocalPreviewBookmark;
  bookmarks: LocalPreviewBookmark[];
  revision: number;
}

export interface LocalPreviewBookmarkDeleteResponse {
  deleted: boolean;
  bookmarks: LocalPreviewBookmark[];
  revision: number;
}

function parseStoreFromResponse(res: { bookmarks?: unknown; revision?: unknown } | null | undefined): LocalPreviewBookmarkStore {
  return normalizeLocalPreviewBookmarkStore({
    version: 1,
    revision: typeof res?.revision === 'number' ? res.revision : 0,
    items: Array.isArray(res?.bookmarks) ? res.bookmarks : [],
  });
}

export async function fetchLocalPreviewBookmarks(
  signal?: AbortSignal,
): Promise<LocalPreviewBookmarksFetchResponse> {
  const res = await apiFetch<{ ok?: boolean; bookmarks?: unknown; revision?: unknown }>(
    LOCAL_PREVIEW_BOOKMARKS_API_PATH,
    signal ? { signal } : undefined,
  );
  const store = parseStoreFromResponse(res);
  return { bookmarks: store.items, revision: store.revision };
}

export async function saveLocalPreviewBookmark(
  input: LocalPreviewBookmarkSaveInput,
): Promise<LocalPreviewBookmarkSaveResponse> {
  const res = await apiFetch<{ ok?: boolean; bookmark: LocalPreviewBookmark; bookmarks?: unknown; revision?: unknown }>(
    LOCAL_PREVIEW_BOOKMARKS_API_PATH,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  const store = parseStoreFromResponse(res);
  return {
    bookmark: res.bookmark,
    bookmarks: store.items,
    revision: store.revision,
  };
}

export async function deleteLocalPreviewBookmark(
  selector: LocalPreviewBookmarkDeleteSelector,
): Promise<LocalPreviewBookmarkDeleteResponse> {
  if (selector.id) {
    const res = await apiFetch<{ ok?: boolean; deleted?: boolean; bookmarks?: unknown; revision?: unknown }>(
      `${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${encodeURIComponent(selector.id)}`,
      { method: 'DELETE' },
    );
    const store = parseStoreFromResponse(res);
    return {
      deleted: res?.deleted === true,
      bookmarks: store.items,
      revision: store.revision,
    };
  }
  const res = await apiFetch<{ ok?: boolean; deleted?: boolean; bookmarks?: unknown; revision?: unknown }>(
    LOCAL_PREVIEW_BOOKMARKS_API_PATH,
    {
      method: 'DELETE',
      body: JSON.stringify(selector),
    },
  );
  const store = parseStoreFromResponse(res);
  return {
    deleted: res?.deleted === true,
    bookmarks: store.items,
    revision: store.revision,
  };
}
