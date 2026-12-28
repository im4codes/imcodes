/**
 * Local previews for composer attachments.
 *
 * The composer only keeps `{ path, name, seq, id, serverId }` per attachment, so
 * once a file is uploaded there is nothing to show for it. While the original
 * `File` is still in hand we keep an object URL for it, which makes the preview
 * instant and independent of the network. Attachments restored from a saved
 * draft (after a reload) have no entry here and fall back to the authenticated
 * download URL.
 */

import {
  evictChatImagePreviewUrl,
  trackChatImagePreviewUrl,
} from './chat-image-preview-cache.js';
import { getCurrentAuthScope, registerAuthScopedCleanup } from './stores/auth-scope.js';

const IMAGE_NAME_PATTERN = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|svg)$/i;
/** Enough for any realistic draft; the oldest URLs are revoked past this. */
const MAX_CACHED_PREVIEWS = 40;

export interface AttachmentPreviewScope {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  serverId?: string | null;
  sessionName?: string | null;
}

interface AttachmentPreviewEntry {
  url: string;
  createdAt: number;
}

const previews = new Map<string, AttachmentPreviewEntry>();
let authCleanupRegistered = false;

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearAttachmentPreviewCache);
}

function buildPreviewKey(path: string, scope?: AttachmentPreviewScope): string {
  const authScope = getCurrentAuthScope(scope?.externalRelayOrigin, scope?.accountUserId);
  return JSON.stringify([
    authScope.origin,
    authScope.userId ?? '',
    scope?.serverId?.trim() ?? '',
    scope?.sessionName?.trim() ?? '',
    path,
  ]);
}

export function getAttachmentPreviewScopeKey(path: string, scope?: AttachmentPreviewScope): string {
  return buildPreviewKey(path, scope);
}

export function isPreviewableImageName(name: string): boolean {
  return IMAGE_NAME_PATTERN.test(name.trim());
}

/** Remember a preview for an uploaded file, scoped by relay/account/server/session + daemon path. */
export function rememberAttachmentPreview(
  path: string,
  file: Blob & { name?: string; type?: string },
  scope?: AttachmentPreviewScope,
): void {
  ensureAuthCleanup();
  const looksLikeImage = (file.type ?? '').startsWith('image/') || isPreviewableImageName(file.name ?? '');
  if (!looksLikeImage || typeof URL.createObjectURL !== 'function' || !(file instanceof Blob)) return;
  const key = buildPreviewKey(path, scope);
  forgetAttachmentPreview(path, undefined, scope);
  // Cosmetic: a webview that refuses an object URL must not fail the upload
  // this preview belongs to (the transfer has already committed).
  let url: string;
  try { url = URL.createObjectURL(file); } catch { return; }
  trackChatImagePreviewUrl(url);
  previews.set(key, { url, createdAt: Date.now() });
  while (previews.size > MAX_CACHED_PREVIEWS) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    const entry = previews.get(oldest);
    previews.delete(oldest);
    if (entry) evictChatImagePreviewUrl(entry.url);
  }
}

export function getAttachmentPreview(path: string, scope?: AttachmentPreviewScope): string | undefined {
  ensureAuthCleanup();
  return previews.get(buildPreviewKey(path, scope))?.url;
}

export function getAttachmentPreviewMeta(
  path: string,
  scope?: AttachmentPreviewScope,
): { url: string; createdAt: number } | undefined {
  ensureAuthCleanup();
  const entry = previews.get(buildPreviewKey(path, scope));
  return entry ? { url: entry.url, createdAt: entry.createdAt } : undefined;
}

/**
 * Forget a cached attachment preview by path within the active scope. When
 * `expectedUrl` is provided, only removes it if the cached entry still matches
 * that exact URL so a newer upload at the same path is never accidentally
 * cleared. Revocation goes through the shared retain/release counter so
 * mounted thumbnails and open Lightboxes never lose a URL while still
 * displaying it.
 */
export function forgetAttachmentPreview(
  path: string,
  expectedUrl?: string,
  scope?: AttachmentPreviewScope,
): boolean {
  const key = buildPreviewKey(path, scope);
  const entry = previews.get(key);
  if (!entry) return false;
  if (expectedUrl !== undefined && entry.url !== expectedUrl) return false;
  previews.delete(key);
  evictChatImagePreviewUrl(entry.url);
  return true;
}

/** Revoke and drop every cached attachment preview URL (called on logout/account switch). */
export function clearAttachmentPreviewCache(): void {
  const entries = Array.from(previews.values());
  previews.clear();
  for (const entry of entries) {
    evictChatImagePreviewUrl(entry.url);
  }
}
