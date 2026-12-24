export const FILE_PREVIEW_VERSION_FIELDS = {
  CACHED_VERSION: 'cachedVersion',
  FILE_VERSION: 'fileVersion',
  MTIME_MS: 'mtimeMs',
  SIZE: 'size',
  NOT_MODIFIED: 'notModified',
} as const;

/**
 * Format a deterministic file version fingerprint from byte size and mtimeMs.
 * Uses integer millisecond precision so same-second replacements are detected
 * whenever either size or mtimeMs changes.
 */
export function formatFilePreviewVersion(size: number, mtimeMs: number): string | undefined {
  if (!Number.isFinite(size) || size < 0 || !Number.isFinite(mtimeMs) || mtimeMs < 0) {
    return undefined;
  }
  return `${Math.trunc(size)}:${Math.floor(mtimeMs)}`;
}

/**
 * Extract a file preview version from an `fs.read_response`-shaped payload,
 * remaining backward-compatible with older daemons that send only `size` + `mtime`.
 */
export function resolveFilePreviewVersionFromResponse(msg: {
  fileVersion?: unknown;
  size?: unknown;
  mtimeMs?: unknown;
  mtime?: unknown;
}): string | undefined {
  if (typeof msg.fileVersion === 'string' && msg.fileVersion.length > 0) {
    return msg.fileVersion;
  }
  if (typeof msg.size === 'number') {
    const mtime = typeof msg.mtimeMs === 'number'
      ? msg.mtimeMs
      : (typeof msg.mtime === 'number' ? msg.mtime : undefined);
    if (mtime !== undefined) {
      return formatFilePreviewVersion(msg.size, mtime);
    }
  }
  return undefined;
}
