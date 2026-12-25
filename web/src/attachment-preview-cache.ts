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

const IMAGE_NAME_PATTERN = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|svg)$/i;
/** Enough for any realistic draft; the oldest URLs are revoked past this. */
const MAX_CACHED_PREVIEWS = 40;

interface AttachmentPreviewEntry {
  url: string;
  createdAt: number;
}

const previews = new Map<string, AttachmentPreviewEntry>();

export function isPreviewableImageName(name: string): boolean {
  return IMAGE_NAME_PATTERN.test(name.trim());
}

/** Remember a preview for an uploaded file, keyed by its daemon path. */
export function rememberAttachmentPreview(path: string, file: Blob & { name?: string; type?: string }): void {
  const looksLikeImage = (file.type ?? '').startsWith('image/') || isPreviewableImageName(file.name ?? '');
  if (!looksLikeImage || typeof URL.createObjectURL !== 'function' || !(file instanceof Blob)) return;
  forgetAttachmentPreview(path);
  // Cosmetic: a webview that refuses an object URL must not fail the upload
  // this preview belongs to (the transfer has already committed).
  let url: string;
  try { url = URL.createObjectURL(file); } catch { return; }
  trackChatImagePreviewUrl(url);
  previews.set(path, { url, createdAt: Date.now() });
  while (previews.size > MAX_CACHED_PREVIEWS) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    forgetAttachmentPreview(oldest);
  }
}

export function getAttachmentPreview(path: string): string | undefined {
  return previews.get(path)?.url;
}

export function getAttachmentPreviewMeta(path: string): { url: string; createdAt: number } | undefined {
  const entry = previews.get(path);
  return entry ? { url: entry.url, createdAt: entry.createdAt } : undefined;
}

/**
 * Forget a cached attachment preview by path. When `expectedUrl` is provided,
 * only removes it if the cached entry still matches that exact URL so a newer
 * upload at the same path is never accidentally cleared. Revocation goes through
 * the shared retain/release counter so mounted thumbnails and open Lightboxes
 * never lose a URL while still displaying it.
 */
export function forgetAttachmentPreview(path: string, expectedUrl?: string): boolean {
  const entry = previews.get(path);
  if (!entry) return false;
  if (expectedUrl !== undefined && entry.url !== expectedUrl) return false;
  previews.delete(path);
  evictChatImagePreviewUrl(entry.url);
  return true;
}
