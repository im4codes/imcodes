import { isOpaqueAttachmentId } from '@shared/transport/file-transfer.js';

/**
 * Attachment identifiers are opaque daemon handles, not filesystem paths.
 * Older chat events accidentally persisted the daemon path as `id`; for the
 * upload layout we can recover the stable handle from its parent directory
 * without ever sending that host path to a browser route.
 */
export function isAttachmentId(value: string | undefined | null): value is string {
  return typeof value === 'string' && isOpaqueAttachmentId(value.trim());
}

export function attachmentDownloadId(id?: string, daemonPath?: string): string | null {
  const candidate = id?.trim();
  if (candidate && isAttachmentId(candidate)) {
    return candidate;
  }
  const rawPath = daemonPath?.trim();
  if (!rawPath || /[\\/]$/.test(rawPath)) return null;
  const segments = rawPath.split('\\').join('/').split('/').filter(Boolean);
  if (segments.length < 2) return null;
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  // Uploaded files live at .../<opaque-id>/<original-name>. Only accept the
  // direct upload parent directory, never scanning arbitrary ancestor segments.
  const parent = segments[segments.length - 2];
  return isAttachmentId(parent) ? parent : null;
}

export function attachmentDisplayName(id?: string, originalName?: string, daemonPath?: string): string {
  if (originalName?.trim()) return originalName.trim();
  const path = daemonPath?.split('\\').join('/').split('/').filter(Boolean).pop();
  if (path) return path;
  const candidate = id?.trim();
  if (candidate && !candidate.includes('/') && !candidate.includes('\\')) return candidate;
  return 'attachment';
}

export function isAbsoluteAttachmentPath(path?: string): boolean {
  const value = path?.trim();
  return !!value && (/^\//.test(value) || /^[a-z]:[\\/]/i.test(value) || /^\\\\/.test(value));
}
