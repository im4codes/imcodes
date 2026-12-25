import type {
  FileBrowserPreviewRequest,
  FileBrowserPreviewState,
  FileBrowserPreviewUpdate,
} from './components/file-browser-lazy.js';
import type { HtmlPreviewViewMode } from '@shared/html-preview.js';

export type FilePreviewRequestWithViewMode = FileBrowserPreviewRequest & {
  previewViewMode?: HtmlPreviewViewMode;
};

export type FilePreviewUpdateWithViewMode = FileBrowserPreviewUpdate & {
  previewViewMode?: HtmlPreviewViewMode;
};

export type FilePreviewCache = Record<string, {
  preferDiff?: boolean;
  previewViewMode?: HtmlPreviewViewMode;
  preview: FileBrowserPreviewState;
}>;

export function normalizePreviewViewMode(mode: HtmlPreviewViewMode | undefined): HtmlPreviewViewMode {
  return mode ?? 'source';
}

export function filePreviewStatesEqual(a: FileBrowserPreviewState, b: FileBrowserPreviewState): boolean {
  if (a === b) return true;
  if (a.status !== b.status) return false;
  switch (a.status) {
    case 'idle':
      return true;
    case 'loading':
      return b.status === 'loading' && a.path === b.path;
    case 'ok':
      return b.status === 'ok'
        && a.path === b.path
        && a.content === b.content
        && a.diff === b.diff
        && a.diffHtml === b.diffHtml
        && a.downloadId === b.downloadId
        && a.fileVersion === b.fileVersion;
    case 'image':
      return b.status === 'image'
        && a.path === b.path
        && a.dataUrl === b.dataUrl
        && a.downloadId === b.downloadId
        && a.fileVersion === b.fileVersion;
    case 'office':
      return b.status === 'office'
        && a.path === b.path
        && a.srcUrl === b.srcUrl
        && a.mimeType === b.mimeType
        && a.downloadId === b.downloadId;
    case 'video':
      return b.status === 'video'
        && a.path === b.path
        && a.streamUrl === b.streamUrl
        && a.mimeType === b.mimeType
        && a.downloadId === b.downloadId;
    case 'audio':
      return b.status === 'audio'
        && a.path === b.path
        && a.streamUrl === b.streamUrl
        && a.mimeType === b.mimeType
        && a.downloadId === b.downloadId;
    case 'error':
      return b.status === 'error'
        && a.path === b.path
        && a.error === b.error
        && a.downloadId === b.downloadId;
  }
}

export function buildFilePreviewCacheKey(
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
  rootPath: string | null | undefined,
  filePath: string,
): string {
  const srv = (serverId ?? '').trim();
  const sess = (sessionName ?? '').trim();
  const root = (rootPath ?? '').trim();
  return JSON.stringify([srv, sess, root, filePath]);
}

export function resolveFilePreviewTitle(filePath: string, fallback: string): string {
  const base = filePath.split(/[/\\]/).pop()?.trim();
  if (base) return base;
  const trimmed = filePath.trim();
  return trimmed || fallback;
}

export function updateFilePreviewCache(
  prev: FilePreviewCache,
  update: FilePreviewUpdateWithViewMode,
  cacheKey = update.path,
): FilePreviewCache {
  const existing = prev[cacheKey];
  const previewViewMode = normalizePreviewViewMode(update.previewViewMode);
  if (
    existing
    && existing.preferDiff === update.preferDiff
    && normalizePreviewViewMode(existing.previewViewMode) === previewViewMode
    && filePreviewStatesEqual(existing.preview, update.preview)
  ) {
    return prev;
  }
  return {
    ...prev,
    [cacheKey]: {
      preferDiff: update.preferDiff,
      previewViewMode,
      preview: update.preview,
    },
  };
}

export function applyFilePreviewRequestUpdate(
  prev: FilePreviewRequestWithViewMode | null,
  update: FilePreviewUpdateWithViewMode,
): FilePreviewRequestWithViewMode | null {
  if (!prev) return prev;
  if (prev.path === update.path) {
    const preferDiff = prev.preferDiff ?? update.preferDiff;
    const previewViewMode = normalizePreviewViewMode(update.previewViewMode ?? prev.previewViewMode);
    if (
      prev.preferDiff === preferDiff
      && normalizePreviewViewMode(prev.previewViewMode) === previewViewMode
      && filePreviewStatesEqual(prev.preview ?? { status: 'idle' }, update.preview)
    ) {
      return prev;
    }
    return {
      ...prev,
      preferDiff,
      previewViewMode,
      preview: update.preview,
    };
  }

  // Cross-path updates are accepted only for the explicit loading transition
  // produced by a user selecting another file inside the floating preview.
  // Late ok/error/image/etc. updates from the previously active file must not
  // move the app-level preview request back to an old path after the pinned
  // file manager has already selected a new target.
  if (update.preview.status !== 'loading') return prev;

  return {
    ...prev,
    path: update.path,
    preferDiff: update.preferDiff,
    previewViewMode: normalizePreviewViewMode(update.previewViewMode),
    preview: update.preview,
  };
}

export const MAX_MINIMIZED_FILE_PREVIEWS = 8;

export interface RetainedFilePreviewEntry {
  key: string;
  serverId: string;
  request: FilePreviewRequestWithViewMode;
  minimized: boolean;
  minimizedAt: number | null;
  lastActiveAt: number;
  /** Stable React key for keeping FileBrowser mounted across cross-path navigation inside the same window. */
  mountKey: string;
  initialPath: string;
  windowId: string;
}

export function buildFilePreviewKey(
  serverId: string | null | undefined,
  request: Pick<FilePreviewRequestWithViewMode, 'path' | 'rootPath' | 'sessionName'>,
): string {
  const srv = (serverId ?? '').trim();
  const sess = (request.sessionName ?? '').trim();
  const root = (request.rootPath ?? '').trim();
  return JSON.stringify([srv, sess, root, request.path]);
}

export function allocateFilePreviewWindowId(
  entries: ReadonlyArray<Pick<RetainedFilePreviewEntry, 'windowId'>>,
  baseWindowId = 'file-preview',
): string {
  const used = new Set(entries.map((e) => e.windowId));
  if (!used.has(baseWindowId)) return baseWindowId;
  for (let i = 2; ; i += 1) {
    const candidate = `${baseWindowId}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
}

export function evictOverflowMinimizedPreviews(
  entries: RetainedFilePreviewEntry[],
  maxMinimized = MAX_MINIMIZED_FILE_PREVIEWS,
): { entries: RetainedFilePreviewEntry[]; evicted: RetainedFilePreviewEntry[] } {
  const minimizedEntries = entries.filter((e) => e.minimized);
  const overflow = minimizedEntries.length - maxMinimized;
  if (overflow <= 0) return { entries, evicted: [] };
  const toEvict = new Set(
    [...minimizedEntries]
      .sort((a, b) => (a.minimizedAt ?? 0) - (b.minimizedAt ?? 0))
      .slice(0, overflow)
      .map((e) => e.key),
  );
  return {
    entries: entries.filter((e) => !toEvict.has(e.key)),
    evicted: entries.filter((e) => toEvict.has(e.key)),
  };
}

export function openOrRestoreFilePreviewEntry(
  prev: RetainedFilePreviewEntry[],
  input: {
    serverId: string | null | undefined;
    request: FilePreviewRequestWithViewMode;
    initialPath: string;
    mountSeq: number;
    now: number;
    baseWindowId?: string;
    /** Explicit view mode overrides only when caller intentionally changes mode on reopen. */
    preserveExistingOnRestore?: boolean;
  },
): { entries: RetainedFilePreviewEntry[]; target: RetainedFilePreviewEntry; reused: boolean } {
  const serverId = (input.serverId ?? '').trim();
  const key = buildFilePreviewKey(serverId, input.request);
  // Match strictly against each entry's CURRENT request identity so an instance
  // that navigated A -> B inside the same window never hijacks a reopen of A.
  // When in-window navigation creates a same-identity collision with a minimized
  // retained preview, prefer restoring the minimized instance and its saved mode.
  const matchingEntries = prev.filter((e) => buildFilePreviewKey(e.serverId, e.request) === key);
  const existing = matchingEntries.find((e) => e.minimized) ?? matchingEntries[0];
  if (existing) {
    // Restoring a minimized entry preserves its live mode/content even when the
    // caller (e.g. a plain ChatView path click) passes default source/loading values.
    const preserveLiveState = existing.minimized || input.preserveExistingOnRestore;
    const nextRequest: FilePreviewRequestWithViewMode = preserveLiveState
      ? existing.request
      : {
          ...existing.request,
          preferDiff: input.request.preferDiff ?? existing.request.preferDiff,
          previewViewMode: normalizePreviewViewMode(input.request.previewViewMode ?? existing.request.previewViewMode),
          preview: input.request.preview ?? existing.request.preview,
        };
    const updated: RetainedFilePreviewEntry = {
      ...existing,
      request: nextRequest,
      minimized: false,
      minimizedAt: null,
      lastActiveAt: input.now,
    };
    return {
      entries: prev.map((e) => (e.key === existing.key ? updated : e)),
      target: updated,
      reused: true,
    };
  }
  const usedKeys = new Set(prev.map((e) => e.key));
  const instanceKey = usedKeys.has(key) ? `${key}#${input.mountSeq}` : key;
  const windowId = allocateFilePreviewWindowId(prev, input.baseWindowId);
  const created: RetainedFilePreviewEntry = {
    key: instanceKey,
    serverId,
    request: input.request,
    minimized: false,
    minimizedAt: null,
    lastActiveAt: input.now,
    mountKey: `${instanceKey}#${input.mountSeq}`,
    initialPath: input.initialPath,
    windowId,
  };
  return {
    entries: [...prev, created],
    target: created,
    reused: false,
  };
}

export function minimizeFilePreviewEntry(
  prev: RetainedFilePreviewEntry[],
  key: string,
  now: number,
  maxMinimized = MAX_MINIMIZED_FILE_PREVIEWS,
): { entries: RetainedFilePreviewEntry[]; evicted: RetainedFilePreviewEntry[] } {
  let changed = false;
  const updated = prev.map((entry) => {
    if (entry.key !== key) return entry;
    if (entry.minimized) return entry;
    changed = true;
    return {
      ...entry,
      minimized: true,
      minimizedAt: now,
    };
  });
  if (!changed) return { entries: prev, evicted: [] };
  return evictOverflowMinimizedPreviews(updated, maxMinimized);
}

export function restoreFilePreviewEntry(
  prev: RetainedFilePreviewEntry[],
  key: string,
  now: number,
): { entries: RetainedFilePreviewEntry[]; target: RetainedFilePreviewEntry | null } {
  const existing = prev.find((e) => e.key === key);
  if (!existing) return { entries: prev, target: null };
  if (!existing.minimized) return { entries: prev, target: existing };
  const updated: RetainedFilePreviewEntry = {
    ...existing,
    minimized: false,
    minimizedAt: null,
    lastActiveAt: now,
  };
  return {
    entries: prev.map((e) => (e.key === key ? updated : e)),
    target: updated,
  };
}

export function closeFilePreviewEntry(
  prev: RetainedFilePreviewEntry[],
  key: string,
): { entries: RetainedFilePreviewEntry[]; removed: RetainedFilePreviewEntry | null } {
  const removed = prev.find((e) => e.key === key) ?? null;
  if (!removed) return { entries: prev, removed: null };
  return {
    entries: prev.filter((e) => e.key !== key),
    removed,
  };
}

export function applyFilePreviewEntryUpdate(
  prev: RetainedFilePreviewEntry[],
  key: string,
  update: FilePreviewUpdateWithViewMode,
): RetainedFilePreviewEntry[] {
  let changed = false;
  const next = prev.map((entry) => {
    if (entry.key !== key) return entry;
    const updatedReq = applyFilePreviewRequestUpdate(entry.request, update);
    if (!updatedReq || updatedReq === entry.request) return entry;
    changed = true;
    return { ...entry, request: updatedReq };
  });
  return changed ? next : prev;
}
