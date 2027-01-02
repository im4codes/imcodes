/**
 * Shared contract, bounds, normalization, deduplication, and pure state
 * transitions for synced Local Web Preview / Port-Forwarding bookmarks.
 *
 * Pure data and helpers only — zero Node, browser, or DB side effects.
 */

import { parseTcpTunnelPort } from './local-tcp-tunnel.js';
import { isValidMiniAppId } from './mini-apps.js';

export const LOCAL_PREVIEW_BOOKMARKS_PREF_KEY = 'local_preview_bookmarks_v1' as const;
export const LOCAL_PREVIEW_BOOKMARKS_API_PATH = '/api/local-preview-bookmarks' as const;
export const LOCAL_PREVIEW_BOOKMARKS_MANAGED_SUBPATH = '/managed' as const;
export const LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH = `${LOCAL_PREVIEW_BOOKMARKS_API_PATH}${LOCAL_PREVIEW_BOOKMARKS_MANAGED_SUBPATH}` as const;
export const LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL = 'local_preview_bookmarks_manage' as const;
export const LOCAL_PREVIEW_UI_ENTRY_PHRASE = 'top-right 🌐 Local Web Preview → Bookmarks' as const;
export const LOCAL_PREVIEW_UI_ENTRY_HINT =
  'Open in IM.codes via the top-right 🌐 (Local Web Preview) button → Bookmarks.' as const;

export const LOCAL_PREVIEW_BOOKMARKS_LIMITS = Object.freeze({
  MAX_ITEMS: 60,
  MAX_TITLE_CHARS: 48,
  MAX_PATH_CHARS: 512,
  MAX_SERVER_NAME_CHARS: 64,
  MAX_SERVER_ID_CHARS: 128,
  MAX_ID_CHARS: 64,
  MAX_STORAGE_BYTES: 60 * 1024,
} as const);

export const LOCAL_PREVIEW_BOOKMARK_ERRORS = Object.freeze({
  NOT_FOUND: 'bookmark_not_found',
  CONFLICT: 'bookmark_conflict',
  LIMIT_REACHED: 'limit_reached',
  PAYLOAD_TOO_LARGE: 'payload_too_large',
  CONTROLLED_NODE_DENIED: 'controlled_node_denied',
  FORBIDDEN: 'forbidden',
  INVALID_PORT: 'invalid_port',
  INVALID_SERVER_ID: 'invalid_server_id',
  INVALID_MANAGED_APP_ID: 'invalid_managed_app_id',
} as const);

export interface LocalPreviewBookmark {
  id: string;
  title: string;
  serverId: string;
  serverNameSnapshot: string;
  port: number;
  path: string;
  pinned: boolean;
  /** Optional link to a daemon-managed Mini-App id (`shared/mini-apps.ts`). */
  managedAppId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface LocalPreviewBookmarkStore {
  version: 1;
  revision: number;
  items: LocalPreviewBookmark[];
}

export interface LocalPreviewBookmarkUpsertInput {
  id?: string;
  title?: string;
  serverId: string;
  serverNameSnapshot?: string;
  port: number | string;
  path?: string;
  pinned?: boolean;
  /** Pass a valid app id to link, `null` to clear, or omit to preserve existing link. */
  managedAppId?: string | null;
  /**
   * When set, automated updates matching an existing card by `id` succeed ONLY
   * if that card still exists on the same `serverId` and is linked to this app id.
   */
  expectedManagedAppId?: string;
}

export interface LocalPreviewBookmarkDeleteSelector {
  id?: string;
  serverId?: string;
  port?: number | string;
  path?: string;
  /** When set, delete only if the matched bookmark is still linked to this managed app id. */
  expectedManagedAppId?: string;
  /** When set, delete only if the matched bookmark is still bound to this server id. */
  expectedServerId?: string;
}

export interface LocalPreviewBookmarkMetadataPatch {
  pinned?: boolean;
  /** Pass a valid app id to link, `null` to clear, or omit to preserve existing link. */
  managedAppId?: string | null;
}

export type LocalPreviewBookmarkUpsertResult =
  | { ok: true; store: LocalPreviewBookmarkStore; bookmark: LocalPreviewBookmark }
  | { ok: false; error: 'invalid_server_id' | 'invalid_port' | 'invalid_managed_app_id' | 'limit_reached' | 'bookmark_conflict' | 'bookmark_not_found' };

export type LocalPreviewBookmarkDeleteResult =
  | { ok: true; deleted: boolean; store: LocalPreviewBookmarkStore }
  | { ok: false; error: 'invalid_selector' };

export type LocalPreviewBookmarkPinResult =
  | { ok: true; store: LocalPreviewBookmarkStore; bookmark: LocalPreviewBookmark }
  | { ok: false; error: 'bookmark_not_found' | 'invalid_managed_app_id' | 'bookmark_conflict' };

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

function stripControlChars(raw: string): string {
  return raw.replace(CONTROL_CHARS_RE, '');
}

function clampString(raw: string, maxChars: number): string {
  return raw.length > maxChars ? raw.slice(0, maxChars) : raw;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.trunc(value);
}

export function emptyLocalPreviewBookmarkStore(): LocalPreviewBookmarkStore {
  return { version: 1, revision: 0, items: [] };
}

export function normalizeLocalPreviewBookmarkId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlChars(raw).trim();
  if (!cleaned || cleaned.length > LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_ID_CHARS) return null;
  return cleaned;
}

export function normalizeLocalPreviewBookmarkManagedAppId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  return isValidMiniAppId(raw) ? raw : null;
}

export function normalizeLocalPreviewBookmarkServerId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlChars(raw).trim();
  if (!cleaned || cleaned.length > LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_SERVER_ID_CHARS) return null;
  return cleaned;
}

export function normalizeLocalPreviewBookmarkServerName(raw: unknown, fallbackServerId = ''): string {
  if (typeof raw === 'string') {
    const cleaned = stripControlChars(raw).trim();
    if (cleaned) return clampString(cleaned, LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_SERVER_NAME_CHARS);
  }
  return clampString(stripControlChars(fallbackServerId).trim(), LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_SERVER_NAME_CHARS);
}

/** Normalize a local preview path to start with `/`, strip control chars, and clamp length. */
export function normalizeLocalPreviewBookmarkPath(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const cleaned = stripControlChars(raw).trim();
  if (!cleaned) return '/';
  const withSlash = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return clampString(withSlash, LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_PATH_CHARS);
}

export function defaultLocalPreviewBookmarkTitle(port: number, path: string): string {
  const normalizedPath = normalizeLocalPreviewBookmarkPath(path);
  const raw = normalizedPath === '/' ? `:${port}` : `:${port}${normalizedPath}`;
  return clampString(raw, LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_TITLE_CHARS);
}

export function normalizeLocalPreviewBookmarkTitle(
  raw: unknown,
  port: number,
  path: string,
): string {
  if (typeof raw === 'string') {
    const cleaned = stripControlChars(raw).trim();
    if (cleaned) return clampString(cleaned, LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_TITLE_CHARS);
  }
  return defaultLocalPreviewBookmarkTitle(port, path);
}

export function makeLocalPreviewBookmarkTargetKey(
  serverId: string,
  port: number,
  path: string,
): string {
  const cleanServerId = stripControlChars(serverId).trim();
  return `${cleanServerId}:${port}:${normalizeLocalPreviewBookmarkPath(path)}`;
}

export function sortLocalPreviewBookmarks(items: readonly LocalPreviewBookmark[]): LocalPreviewBookmark[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.title.localeCompare(b.title);
  });
}

function shouldReplaceDuplicate(existing: LocalPreviewBookmark, candidate: LocalPreviewBookmark): boolean {
  if (candidate.updatedAt !== existing.updatedAt) return candidate.updatedAt > existing.updatedAt;
  if (candidate.pinned !== existing.pinned) return candidate.pinned;
  return false;
}

function sanitizeBookmarkEntry(raw: unknown): LocalPreviewBookmark | null {
  if (!isPlainRecord(raw)) return null;
  const id = normalizeLocalPreviewBookmarkId(raw.id);
  const serverId = normalizeLocalPreviewBookmarkServerId(raw.serverId);
  const port = parseTcpTunnelPort(raw.port);
  if (!id || !serverId || port === null) return null;
  const path = normalizeLocalPreviewBookmarkPath(raw.path);
  const title = normalizeLocalPreviewBookmarkTitle(raw.title, port, path);
  const serverNameSnapshot = normalizeLocalPreviewBookmarkServerName(raw.serverNameSnapshot, serverId);
  const pinned = raw.pinned === true;
  const managedAppId = normalizeLocalPreviewBookmarkManagedAppId(raw.managedAppId);
  const createdAt = normalizeNonNegativeInt(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeInt(raw.updatedAt, createdAt);
  return {
    id,
    title,
    serverId,
    serverNameSnapshot,
    port,
    path,
    pinned,
    ...(managedAppId ? { managedAppId } : {}),
    createdAt,
    updatedAt,
  };
}

/**
 * Defensively parse, sanitize, deduplicate (by `id` and target key), sort
 * (`pinned desc, updatedAt desc`), and cap a stored bookmark payload.
 */
export function normalizeLocalPreviewBookmarkStore(raw: unknown): LocalPreviewBookmarkStore {
  if (!isPlainRecord(raw)) return emptyLocalPreviewBookmarkStore();
  const revision = normalizeNonNegativeInt(raw.revision, 0);
  const rawItems = Array.isArray(raw.items) ? raw.items : [];

  const byId = new Map<string, LocalPreviewBookmark>();
  for (const entry of rawItems) {
    const clean = sanitizeBookmarkEntry(entry);
    if (!clean) continue;
    const prev = byId.get(clean.id);
    if (!prev || shouldReplaceDuplicate(prev, clean)) {
      byId.set(clean.id, clean);
    }
  }

  const byTarget = new Map<string, LocalPreviewBookmark>();
  for (const clean of byId.values()) {
    const key = makeLocalPreviewBookmarkTargetKey(clean.serverId, clean.port, clean.path);
    const prev = byTarget.get(key);
    if (!prev || shouldReplaceDuplicate(prev, clean)) {
      byTarget.set(key, clean);
    }
  }

  const sorted = sortLocalPreviewBookmarks(Array.from(byTarget.values()))
    .slice(0, LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_ITEMS);

  return {
    version: 1,
    revision,
    items: sorted,
  };
}

function generateBookmarkId(now: number): string {
  const rand = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : Math.random().toString(36).slice(2, 14);
  return `lpb_${now.toString(36)}_${rand}`;
}

/**
 * Idempotently upsert a bookmark by `id` or `(serverId, port, path)`.
 * Rejects inserting a new item past `MAX_ITEMS` while allowing updates to existing items.
 */
export function upsertLocalPreviewBookmark(
  store: LocalPreviewBookmarkStore,
  input: LocalPreviewBookmarkUpsertInput,
  now = Date.now(),
): LocalPreviewBookmarkUpsertResult {
  const serverId = normalizeLocalPreviewBookmarkServerId(input.serverId);
  if (!serverId) return { ok: false, error: 'invalid_server_id' };

  const port = parseTcpTunnelPort(input.port);
  if (port === null) return { ok: false, error: 'invalid_port' };

  const path = normalizeLocalPreviewBookmarkPath(input.path);
  const targetKey = makeLocalPreviewBookmarkTargetKey(serverId, port, path);
  const explicitId = input.id !== undefined ? normalizeLocalPreviewBookmarkId(input.id) : null;

  let explicitManagedAppId: string | null | undefined;
  if (input.managedAppId === null) {
    explicitManagedAppId = null;
  } else if (input.managedAppId !== undefined) {
    const cleanManagedAppId = normalizeLocalPreviewBookmarkManagedAppId(input.managedAppId);
    if (!cleanManagedAppId) return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID };
    explicitManagedAppId = cleanManagedAppId;
  }

  let expectedManagedAppId: string | undefined;
  if (input.expectedManagedAppId !== undefined) {
    const cleanExpectedManagedAppId = normalizeLocalPreviewBookmarkManagedAppId(input.expectedManagedAppId);
    if (!cleanExpectedManagedAppId) return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID };
    expectedManagedAppId = cleanExpectedManagedAppId;
  }

  const existingById = explicitId ? store.items.find((item) => item.id === explicitId) : undefined;
  if (expectedManagedAppId !== undefined && input.id !== undefined) {
    if (!existingById) {
      return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.NOT_FOUND };
    }
    if (existingById.serverId !== serverId || existingById.managedAppId !== expectedManagedAppId) {
      return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT };
    }
  }
  const existingByManagedAppId = !explicitId && typeof explicitManagedAppId === 'string'
    ? store.items.find((item) => item.serverId === serverId && item.managedAppId === explicitManagedAppId)
    : undefined;
  const existingByTarget = store.items.find(
    (item) => makeLocalPreviewBookmarkTargetKey(item.serverId, item.port, item.path) === targetKey,
  );
  // Editing an existing bookmark (by id or managedAppId) must never silently delete
  // a distinct card that already owns the requested target triple or managedAppId link.
  const identityMatch = existingById ?? existingByManagedAppId;
  if (identityMatch && existingByTarget && identityMatch.id !== existingByTarget.id) {
    return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT };
  }
  const baseExisting = identityMatch ?? existingByTarget;
  if (expectedManagedAppId !== undefined && baseExisting) {
    if (baseExisting.serverId !== serverId || baseExisting.managedAppId !== expectedManagedAppId) {
      return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT };
    }
  }
  if (typeof explicitManagedAppId === 'string') {
    // Reject hijacking another card's managedAppId link on the same server.
    const otherOwner = store.items.find(
      (item) => item.serverId === serverId && item.managedAppId === explicitManagedAppId && item.id !== baseExisting?.id,
    );
    if (otherOwner) {
      return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT };
    }
    // Reject overwriting a different app's link on the matched card.
    if (baseExisting?.managedAppId && baseExisting.managedAppId !== explicitManagedAppId) {
      return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT };
    }
    // Never silently claim ownership of an unlinked human card unless the caller
    // explicitly matched that existing card by its own id.
    if (!existingById && existingByTarget && !existingByTarget.managedAppId && !existingByManagedAppId) {
      return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT };
    }
  }

  const hasExplicitTitle = typeof input.title === 'string' && stripControlChars(input.title).trim().length > 0;
  const title = hasExplicitTitle
    ? normalizeLocalPreviewBookmarkTitle(input.title, port, path)
    : (baseExisting?.title ?? defaultLocalPreviewBookmarkTitle(port, path));

  const serverNameSnapshot = normalizeLocalPreviewBookmarkServerName(
    input.serverNameSnapshot ?? baseExisting?.serverNameSnapshot,
    serverId,
  );

  const pinned = typeof input.pinned === 'boolean'
    ? input.pinned
    : (baseExisting?.pinned ?? false);

  const managedAppId = explicitManagedAppId === null
    ? undefined
    : (explicitManagedAppId ?? baseExisting?.managedAppId);

  const nextId = baseExisting?.id ?? explicitId ?? generateBookmarkId(now);
  const createdAt = baseExisting?.createdAt ?? Math.trunc(now);
  const updatedAt = Math.max(Math.trunc(now), (baseExisting?.updatedAt ?? 0) + (baseExisting ? 1 : 0));

  const bookmark: LocalPreviewBookmark = {
    id: nextId,
    title,
    serverId,
    serverNameSnapshot,
    port,
    path,
    pinned,
    ...(managedAppId ? { managedAppId } : {}),
    createdAt,
    updatedAt,
  };

  const remaining = store.items.filter((item) => {
    if (item.id === nextId) return false;
    if (makeLocalPreviewBookmarkTargetKey(item.serverId, item.port, item.path) === targetKey) return false;
    return true;
  });

  if (!baseExisting && remaining.length >= LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_ITEMS) {
    return { ok: false, error: 'limit_reached' };
  }

  const nextItems = sortLocalPreviewBookmarks([bookmark, ...remaining]);
  return {
    ok: true,
    bookmark,
    store: {
      version: 1,
      revision: store.revision + 1,
      items: nextItems,
    },
  };
}

/** Delete a bookmark by `id` (optionally guarded by `expectedManagedAppId`) or `(serverId, port, path)`. */
export function deleteLocalPreviewBookmark(
  store: LocalPreviewBookmarkStore,
  selector: LocalPreviewBookmarkDeleteSelector,
): LocalPreviewBookmarkDeleteResult {
  const expectedManagedAppId = selector.expectedManagedAppId !== undefined
    ? normalizeLocalPreviewBookmarkManagedAppId(selector.expectedManagedAppId)
    : undefined;
  if (selector.expectedManagedAppId !== undefined && !expectedManagedAppId) {
    return { ok: false, error: 'invalid_selector' };
  }
  const expectedServerId = selector.expectedServerId !== undefined
    ? normalizeLocalPreviewBookmarkServerId(selector.expectedServerId)
    : undefined;
  if (selector.expectedServerId !== undefined && !expectedServerId) {
    return { ok: false, error: 'invalid_selector' };
  }

  const matchesExpectedOwner = (item: LocalPreviewBookmark): boolean => (
    (expectedManagedAppId === undefined || item.managedAppId === expectedManagedAppId)
    && (expectedServerId === undefined || item.serverId === expectedServerId)
  );

  const id = selector.id !== undefined ? normalizeLocalPreviewBookmarkId(selector.id) : null;
  if (id) {
    const nextItems = store.items.filter((item) => !(item.id === id && matchesExpectedOwner(item)));
    if (nextItems.length === store.items.length) {
      return { ok: true, deleted: false, store };
    }
    return {
      ok: true,
      deleted: true,
      store: {
        version: 1,
        revision: store.revision + 1,
        items: nextItems,
      },
    };
  }

  const serverId = normalizeLocalPreviewBookmarkServerId(selector.serverId);
  const port = parseTcpTunnelPort(selector.port);
  if (!serverId || port === null) {
    return { ok: false, error: 'invalid_selector' };
  }
  const targetKey = makeLocalPreviewBookmarkTargetKey(serverId, port, normalizeLocalPreviewBookmarkPath(selector.path));
  const nextItems = store.items.filter((item) => !(
    makeLocalPreviewBookmarkTargetKey(item.serverId, item.port, item.path) === targetKey
    && matchesExpectedOwner(item)
  ));
  if (nextItems.length === store.items.length) {
    return { ok: true, deleted: false, store };
  }
  return {
    ok: true,
    deleted: true,
    store: {
      version: 1,
      revision: store.revision + 1,
      items: nextItems,
    },
  };
}

/**
 * Atomically update metadata fields (`pinned` and/or `managedAppId`) on an existing bookmark by `id`.
 * Never resurrects a deleted card, never overwrites unrelated fields, and rejects duplicate/conflicting links.
 */
export function updateLocalPreviewBookmarkMetadata(
  store: LocalPreviewBookmarkStore,
  id: string,
  patch: LocalPreviewBookmarkMetadataPatch,
  now = Date.now(),
): LocalPreviewBookmarkPinResult {
  const cleanId = normalizeLocalPreviewBookmarkId(id);
  if (!cleanId) return { ok: false, error: 'bookmark_not_found' };
  const existing = store.items.find((item) => item.id === cleanId);
  if (!existing) return { ok: false, error: 'bookmark_not_found' };

  let nextManagedAppId = existing.managedAppId;
  if (patch.managedAppId === null) {
    nextManagedAppId = undefined;
  } else if (patch.managedAppId !== undefined) {
    const cleanAppId = normalizeLocalPreviewBookmarkManagedAppId(patch.managedAppId);
    if (!cleanAppId) return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID };
    const duplicate = store.items.find(
      (item) => item.id !== existing.id && item.serverId === existing.serverId && item.managedAppId === cleanAppId,
    );
    if (duplicate) {
      return { ok: false, error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT };
    }
    nextManagedAppId = cleanAppId;
  }

  const nextUpdatedAt = Math.max(Math.trunc(now), existing.updatedAt + 1);
  const baseBookmark: LocalPreviewBookmark = {
    id: existing.id,
    title: existing.title,
    serverId: existing.serverId,
    serverNameSnapshot: existing.serverNameSnapshot,
    port: existing.port,
    path: existing.path,
    pinned: typeof patch.pinned === 'boolean' ? patch.pinned : existing.pinned,
    ...(nextManagedAppId ? { managedAppId: nextManagedAppId } : {}),
    createdAt: existing.createdAt,
    updatedAt: nextUpdatedAt,
  };
  const nextItems = sortLocalPreviewBookmarks(
    store.items.map((item) => (item.id === cleanId ? baseBookmark : item)),
  );
  return {
    ok: true,
    bookmark: baseBookmark,
    store: {
      version: 1,
      revision: store.revision + 1,
      items: nextItems,
    },
  };
}

/**
 * Update ONLY the `pinned` field of an existing bookmark by `id`.
 * Never resurrects a deleted card or overwrites concurrently updated fields.
 */
export function setLocalPreviewBookmarkPinned(
  store: LocalPreviewBookmarkStore,
  id: string,
  pinned: boolean,
  now = Date.now(),
): LocalPreviewBookmarkPinResult {
  return updateLocalPreviewBookmarkMetadata(store, id, { pinned }, now);
}
