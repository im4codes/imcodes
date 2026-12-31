import {
  LOCAL_PREVIEW_BOOKMARK_ERRORS,
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  normalizeLocalPreviewBookmarkStore,
  type LocalPreviewBookmark,
  type LocalPreviewBookmarkDeleteSelector,
  type LocalPreviewBookmarkStore,
} from '@shared/local-preview-bookmarks.js';
import { ApiError, apiFetch } from '../api.js';

export type LocalPreviewBookmarkErrorCode =
  | 'load_failed'
  | 'save_failed'
  | 'delete_failed'
  | 'conflict'
  | 'not_found'
  | 'limit_reached'
  | 'payload_too_large'
  | 'controlled_node_denied'
  | 'forbidden'
  | 'invalid_port'
  | 'invalid_server_id';

export function mapLocalPreviewBookmarkErrorCode(
  err: unknown,
  fallback: LocalPreviewBookmarkErrorCode,
): LocalPreviewBookmarkErrorCode {
  let status = 0;
  let code = '';
  if (err instanceof ApiError) {
    status = err.status;
    code = typeof err.body === 'string' ? err.body : '';
  } else if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; body?: unknown; error?: unknown; message?: unknown };
    if (typeof rec.status === 'number') status = rec.status;
    if (typeof rec.error === 'string') code = rec.error;
    else if (typeof rec.body === 'string') code = rec.body;
    else if (typeof rec.message === 'string') code = rec.message;
  } else if (typeof err === 'string') {
    code = err;
  }
  const lower = code.toLowerCase();
  if (status === 409 || lower.includes(LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT)) return 'conflict';
  if (status === 404 || lower.includes(LOCAL_PREVIEW_BOOKMARK_ERRORS.NOT_FOUND)) return 'not_found';
  if (lower.includes(LOCAL_PREVIEW_BOOKMARK_ERRORS.LIMIT_REACHED)) return 'limit_reached';
  if (lower.includes(LOCAL_PREVIEW_BOOKMARK_ERRORS.PAYLOAD_TOO_LARGE)) return 'payload_too_large';
  if (lower.includes(LOCAL_PREVIEW_BOOKMARK_ERRORS.CONTROLLED_NODE_DENIED)) return 'controlled_node_denied';
  if (status === 403 || status === 401 || lower.includes(LOCAL_PREVIEW_BOOKMARK_ERRORS.FORBIDDEN)) return 'forbidden';
  if (lower.includes(LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_PORT)) return 'invalid_port';
  if (lower.includes(LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_SERVER_ID)) return 'invalid_server_id';
  return fallback;
}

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
  /** Optional optimistic concurrency precondition (card's last known updatedAt). */
  expectedUpdatedAt?: number;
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

export async function patchLocalPreviewBookmarkPin(
  id: string,
  pinned: boolean,
): Promise<LocalPreviewBookmarkSaveResponse> {
  const res = await apiFetch<{ ok?: boolean; bookmark: LocalPreviewBookmark; bookmarks?: unknown; revision?: unknown }>(
    `${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ pinned }),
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
