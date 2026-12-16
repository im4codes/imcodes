import { isLoopbackServerHostname } from '@shared/locale-default-servers.js';

/** Client-side URL validation: must be HTTPS (except loopback HTTP for dev). */
export function isValidServerUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' && isLoopbackServerHostname(parsed.hostname)) return true;
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeServerUrl(url: string | null | undefined): string | null {
  const trimmed = String(url ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!isValidServerUrl(parsed.href)) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}${parsed.search}${parsed.hash}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}
