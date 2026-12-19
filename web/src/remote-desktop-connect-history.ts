import {
  clampRemoteDesktopSavedDeviceCustomName,
  isCanonicalRemoteDesktopConnectNodeIdString,
} from '@shared/remote-desktop-access.js';

export const REMOTE_DESKTOP_CONNECT_HISTORY_MAX = 20;
export const REMOTE_DESKTOP_SAVED_BOOKMARKS_MAX = 50;

const HISTORY_STORAGE_PREFIX = 'imcodes_rd_connect_history_v1:';
const BOOKMARKS_STORAGE_PREFIX = 'imcodes_rd_saved_bookmarks_v1:';

const VALID_MODES = new Set<RemoteDesktopConnectHistoryMode>(['consent', 'password', 'invite']);
const VALID_OUTCOMES = new Set<RemoteDesktopConnectHistoryOutcome>([
  'approved',
  'waiting_for_consent',
  'denied',
  'timeout',
  'cancelled',
  'device_offline',
  'unavailable',
  'failed',
]);

export type RemoteDesktopConnectHistoryMode = 'consent' | 'password' | 'invite';

export type RemoteDesktopConnectHistoryOutcome =
  | 'approved'
  | 'waiting_for_consent'
  | 'denied'
  | 'timeout'
  | 'cancelled'
  | 'device_offline'
  | 'unavailable'
  | 'failed';

export interface RemoteDesktopConnectHistoryScope {
  serverUrl?: string | null;
  userId?: string | null;
}

/** Non-secret connection history item. Never stores passwords, tickets, tokens, or keys. */
export interface RemoteDesktopConnectHistoryEntry {
  publicNodeId: string;
  name?: string;
  mode: RemoteDesktopConnectHistoryMode;
  lastOutcome: RemoteDesktopConnectHistoryOutcome;
  connectedAt: number;
}

/** Non-secret local remote desktop bookmark (works for both consent-only and password nodes). */
export interface RemoteDesktopLocalBookmark {
  publicNodeId: string;
  name: string;
  savedAt: number;
  updatedAt: number;
}

function normalizeScopePart(value: string | null | undefined, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? encodeURIComponent(trimmed) : fallback;
}

function normalizeServerScope(serverUrl: string | null | undefined): string {
  const trimmed = typeof serverUrl === 'string' ? serverUrl.trim() : '';
  if (!trimmed) {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return encodeURIComponent(window.location.origin);
    }
    return 'default';
  }
  try {
    return encodeURIComponent(new URL(trimmed).origin);
  } catch {
    return encodeURIComponent(trimmed.replace(/\/+$/, ''));
  }
}

function scopeKeySuffix(scope?: RemoteDesktopConnectHistoryScope): string {
  const serverPart = normalizeServerScope(scope?.serverUrl);
  const userPart = normalizeScopePart(scope?.userId, 'anon');
  return `${serverPart}:${userPart}`;
}

function historyStorageKey(scope?: RemoteDesktopConnectHistoryScope): string {
  return `${HISTORY_STORAGE_PREFIX}${scopeKeySuffix(scope)}`;
}

function bookmarksStorageKey(scope?: RemoteDesktopConnectHistoryScope): string {
  return `${BOOKMARKS_STORAGE_PREFIX}${scopeKeySuffix(scope)}`;
}

function safeReadJsonArray(key: string): unknown[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeWriteJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore private-browsing / disabled / quota-exceeded storage errors.
  }
}

function safeRemoveKey(key: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(key);
  } catch {
    // Ignore private-browsing / disabled storage errors.
  }
}

function normalizeHistoryEntry(raw: unknown): RemoteDesktopConnectHistoryEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (!isCanonicalRemoteDesktopConnectNodeIdString(item.publicNodeId)) return null;
  if (typeof item.mode !== 'string' || !VALID_MODES.has(item.mode as RemoteDesktopConnectHistoryMode)) return null;
  if (typeof item.lastOutcome !== 'string' || !VALID_OUTCOMES.has(item.lastOutcome as RemoteDesktopConnectHistoryOutcome)) return null;
  if (typeof item.connectedAt !== 'number' || !Number.isFinite(item.connectedAt) || item.connectedAt < 0) return null;
  const clampedName = clampRemoteDesktopSavedDeviceCustomName(item.name);
  return {
    publicNodeId: item.publicNodeId,
    ...(clampedName ? { name: clampedName } : {}),
    mode: item.mode as RemoteDesktopConnectHistoryMode,
    lastOutcome: item.lastOutcome as RemoteDesktopConnectHistoryOutcome,
    connectedAt: Math.trunc(item.connectedAt),
  };
}

function normalizeBookmark(raw: unknown): RemoteDesktopLocalBookmark | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (!isCanonicalRemoteDesktopConnectNodeIdString(item.publicNodeId)) return null;
  if (typeof item.savedAt !== 'number' || !Number.isFinite(item.savedAt) || item.savedAt < 0) return null;
  const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) && item.updatedAt >= 0
    ? Math.trunc(item.updatedAt)
    : Math.trunc(item.savedAt);
  return {
    publicNodeId: item.publicNodeId,
    name: clampRemoteDesktopSavedDeviceCustomName(item.name),
    savedAt: Math.trunc(item.savedAt),
    updatedAt,
  };
}

export function loadRemoteDesktopConnectHistory(
  scope?: RemoteDesktopConnectHistoryScope,
): RemoteDesktopConnectHistoryEntry[] {
  const rawItems = safeReadJsonArray(historyStorageKey(scope));
  const seen = new Set<string>();
  const result: RemoteDesktopConnectHistoryEntry[] = [];
  for (const raw of rawItems) {
    const entry = normalizeHistoryEntry(raw);
    if (!entry || seen.has(entry.publicNodeId)) continue;
    seen.add(entry.publicNodeId);
    result.push(entry);
    if (result.length >= REMOTE_DESKTOP_CONNECT_HISTORY_MAX) break;
  }
  return result;
}

export function recordRemoteDesktopConnectHistory(
  scope: RemoteDesktopConnectHistoryScope | undefined,
  input: {
    publicNodeId: string;
    name?: string | null;
    mode: RemoteDesktopConnectHistoryMode;
    lastOutcome: RemoteDesktopConnectHistoryOutcome;
    connectedAt?: number;
  },
): RemoteDesktopConnectHistoryEntry[] {
  const existing = loadRemoteDesktopConnectHistory(scope);
  if (!isCanonicalRemoteDesktopConnectNodeIdString(input.publicNodeId)) return existing;
  if (!VALID_MODES.has(input.mode) || !VALID_OUTCOMES.has(input.lastOutcome)) return existing;
  const previous = existing.find((entry) => entry.publicNodeId === input.publicNodeId);
  const clampedInputName = clampRemoteDesktopSavedDeviceCustomName(input.name);
  const resolvedName = clampedInputName || previous?.name || '';
  const timestamp = typeof input.connectedAt === 'number' && Number.isFinite(input.connectedAt) && input.connectedAt >= 0
    ? Math.trunc(input.connectedAt)
    : Date.now();
  const nextEntry: RemoteDesktopConnectHistoryEntry = {
    publicNodeId: input.publicNodeId,
    ...(resolvedName ? { name: resolvedName } : {}),
    mode: input.mode,
    lastOutcome: input.lastOutcome,
    connectedAt: timestamp,
  };
  const next = [
    nextEntry,
    ...existing.filter((entry) => entry.publicNodeId !== input.publicNodeId),
  ].slice(0, REMOTE_DESKTOP_CONNECT_HISTORY_MAX);
  safeWriteJson(historyStorageKey(scope), next);
  return next;
}

export function removeRemoteDesktopConnectHistoryEntry(
  scope: RemoteDesktopConnectHistoryScope | undefined,
  publicNodeId: string,
): RemoteDesktopConnectHistoryEntry[] {
  const existing = loadRemoteDesktopConnectHistory(scope);
  const next = existing.filter((entry) => entry.publicNodeId !== publicNodeId);
  safeWriteJson(historyStorageKey(scope), next);
  return next;
}

export function clearRemoteDesktopConnectHistory(
  scope?: RemoteDesktopConnectHistoryScope,
): void {
  safeRemoveKey(historyStorageKey(scope));
}

export function loadRemoteDesktopLocalBookmarks(
  scope?: RemoteDesktopConnectHistoryScope,
): RemoteDesktopLocalBookmark[] {
  const rawItems = safeReadJsonArray(bookmarksStorageKey(scope));
  const seen = new Set<string>();
  const result: RemoteDesktopLocalBookmark[] = [];
  for (const raw of rawItems) {
    const bookmark = normalizeBookmark(raw);
    if (!bookmark || seen.has(bookmark.publicNodeId)) continue;
    seen.add(bookmark.publicNodeId);
    result.push(bookmark);
    if (result.length >= REMOTE_DESKTOP_SAVED_BOOKMARKS_MAX) break;
  }
  return result;
}

export function saveRemoteDesktopLocalBookmark(
  scope: RemoteDesktopConnectHistoryScope | undefined,
  input: { publicNodeId: string; name?: string | null; now?: number },
): RemoteDesktopLocalBookmark[] {
  const existing = loadRemoteDesktopLocalBookmarks(scope);
  if (!isCanonicalRemoteDesktopConnectNodeIdString(input.publicNodeId)) return existing;
  const previous = existing.find((entry) => entry.publicNodeId === input.publicNodeId);
  const now = typeof input.now === 'number' && Number.isFinite(input.now) && input.now >= 0
    ? Math.trunc(input.now)
    : Date.now();
  const nextBookmark: RemoteDesktopLocalBookmark = {
    publicNodeId: input.publicNodeId,
    name: clampRemoteDesktopSavedDeviceCustomName(input.name),
    savedAt: previous?.savedAt ?? now,
    updatedAt: now,
  };
  const next = [
    nextBookmark,
    ...existing.filter((entry) => entry.publicNodeId !== input.publicNodeId),
  ].slice(0, REMOTE_DESKTOP_SAVED_BOOKMARKS_MAX);
  safeWriteJson(bookmarksStorageKey(scope), next);
  return next;
}

export function renameRemoteDesktopLocalBookmark(
  scope: RemoteDesktopConnectHistoryScope | undefined,
  publicNodeId: string,
  name: string | null,
  now?: number,
): RemoteDesktopLocalBookmark[] | null {
  const existing = loadRemoteDesktopLocalBookmarks(scope);
  const target = existing.find((entry) => entry.publicNodeId === publicNodeId);
  if (!target) return null;
  const timestamp = typeof now === 'number' && Number.isFinite(now) && now >= 0
    ? Math.trunc(now)
    : Date.now();
  const updated: RemoteDesktopLocalBookmark = {
    ...target,
    name: clampRemoteDesktopSavedDeviceCustomName(name),
    updatedAt: timestamp,
  };
  const next = [
    updated,
    ...existing.filter((entry) => entry.publicNodeId !== publicNodeId),
  ].slice(0, REMOTE_DESKTOP_SAVED_BOOKMARKS_MAX);
  safeWriteJson(bookmarksStorageKey(scope), next);
  return next;
}

export function removeRemoteDesktopLocalBookmark(
  scope: RemoteDesktopConnectHistoryScope | undefined,
  publicNodeId: string,
): RemoteDesktopLocalBookmark[] {
  const existing = loadRemoteDesktopLocalBookmarks(scope);
  const next = existing.filter((entry) => entry.publicNodeId !== publicNodeId);
  safeWriteJson(bookmarksStorageKey(scope), next);
  return next;
}
