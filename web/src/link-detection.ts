import LinkifyIt from 'linkify-it';
import { CHAT_WEB_TLDS, isBareWebDomain } from '@shared/chat-local-path.js';

const linkify = new LinkifyIt();
linkify.tlds([...CHAT_WEB_TLDS], true);

const URL_HARD_STOP_REGEX = /[（【《「『，。；：！？、⬇]/u;
const URL_TRAILING_PUNCTUATION_REGEX = /[.,;:!?)}\]>）】》」』，。；：！？⬇]$/u;
const BARE_DOMAIN_PREV_CHAR_RE = /[\/\\~@#.A-Za-z0-9_-]/;

export interface HttpUrlChunk {
  type: 'text' | 'url';
  value: string;
  href?: string;
  start: number;
}

export function trimDetectedUrl(url: string): string {
  const hardStop = url.search(URL_HARD_STOP_REGEX);
  let next = hardStop >= 0 ? url.slice(0, hardStop) : url;
  while (next.length > 1 && URL_TRAILING_PUNCTUATION_REGEX.test(next)) {
    next = next.slice(0, -1);
  }
  return next;
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

const ALLOWED_PUBLIC_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const SAFE_RASTER_DATA_IMAGE_URL_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|tiff|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=]+$/i;

function trimControlWhitespace(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Shared strict allowlist for inline raster data-URL images across Markdown and HTML/DOCX previews.
 * Permits only base64-encoded raster image MIME types and rejects `image/svg+xml`, HTML, and
 * non-base64/malformed data URLs.
 */
export function sanitizeSafeRasterDataImageUrl(rawSrc: string): string | null {
  const trimmed = trimControlWhitespace(rawSrc);
  if (!trimmed) return null;
  return SAFE_RASTER_DATA_IMAGE_URL_RE.test(trimmed) ? trimmed : null;
}

function normalizeAllowedPublicUrl(rawUrl: string, allowMailto: boolean): string | null {
  let candidate = trimControlWhitespace(rawUrl);
  if (!candidate) return null;

  if (candidate.startsWith('//')) {
    if (!/^\/\/[^/\\?#]+(?:[/?#]|$)/.test(candidate)) return null;
    try {
      const parsed = new URL(candidate, 'https://placeholder.invalid');
      if (
        parsed.protocol !== 'https:'
        || !parsed.hostname
        || parsed.hostname === 'placeholder.invalid'
        || parsed.hostname === '.'
        || parsed.hostname === '..'
      ) {
        return null;
      }
      return `https:${candidate}`;
    } catch {
      return null;
    }
  }

  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    // Support percent-encoded HTTP(S)/mailto URLs (e.g. %68%74%74%70%73%3A...) while
    // rejecting percent-encoded unsafe schemes or control characters.
    try {
      const decoded = trimControlWhitespace(decodeURIComponent(candidate));
      if (!decoded || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return null;
      candidate = decoded;
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(candidate);
    const protocol = parsed.protocol.toLowerCase();
    if (!ALLOWED_PUBLIC_LINK_PROTOCOLS.has(protocol)) return null;
    if (!allowMailto && protocol === 'mailto:') return null;
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Strict scheme allowlist (`http:`, `https:`, `mailto:`, plus validated protocol-relative
 * `//host/...` upgraded to `https://`) for final public link rendering.
 * Rejects `javascript:`, `data:`, `vbscript:`, `file:`, control-char obfuscation, and malformed
 * schemeless/protocol-relative refs (`///...`, `//\...`, `//`).
 */
export function sanitizePublicLinkHref(rawHref: string): string | null {
  return normalizeAllowedPublicUrl(rawHref, true);
}

/**
 * Safe image `src` allowlist for non-local-path Markdown images (`http:`, `https:`, validated
 * protocol-relative `//host/...` upgraded to `https://`, and safe base64 raster data URLs).
 */
export function sanitizePublicImageSrc(rawSrc: string): string | null {
  return sanitizeSafeRasterDataImageUrl(rawSrc) ?? normalizeAllowedPublicUrl(rawSrc, false);
}

export function splitTextByHttpUrls(text: string): HttpUrlChunk[] {
  const matches = linkify.match(text) ?? [];
  const chunks: HttpUrlChunk[] = [];
  let last = 0;

  for (const match of matches) {
    const explicitHttp = isHttpUrl(match.raw);
    if (!explicitHttp) {
      if (match.schema !== '') continue;
      const prevChar = match.index > 0 ? text[match.index - 1] : '';
      if (prevChar && BARE_DOMAIN_PREV_CHAR_RE.test(prevChar)) continue;
    }

    const url = trimDetectedUrl(match.raw);
    if (!url) continue;
    if (!explicitHttp && !isBareWebDomain(url)) continue;

    const start = match.index;
    const end = start + url.length;
    if (start < last) continue;

    if (start > last) chunks.push({ type: 'text', value: text.slice(last, start), start: last });
    chunks.push({
      type: 'url',
      value: url,
      href: explicitHttp ? url : `https://${url}`,
      start,
    });
    last = end;
  }

  if (last < text.length) chunks.push({ type: 'text', value: text.slice(last), start: last });
  return chunks.length ? chunks : [{ type: 'text', value: text, start: 0 }];
}
