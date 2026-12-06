import { validateAliasName } from '@shared/alias-types.js';
import { isControlledNodeId } from '@shared/controlled-node-identity.js';
import { getApiBaseUrl } from '../api.js';
import { DEFAULT_SERVER_URL, isNative } from '../native.js';

/**
 * Resolve the canonical public web base origin used for shareable direct links.
 * On native runtimes (Capacitor iOS/Android where `window.location` is a local
 * bundle origin), prefers the configured HTTPS server base URL and falls back
 * to `https://app.im.codes`.
 */
export function resolveDirectLinkOrigin(explicitOrigin?: string): string {
  const candidate = explicitOrigin?.trim();
  if (candidate && /^https?:\/\//i.test(candidate)) {
    return candidate.replace(/\/+$/, '');
  }
  if (isNative()) {
    const apiBase = getApiBaseUrl()?.trim();
    if (apiBase && /^https?:\/\//i.test(apiBase)) {
      return apiBase.replace(/\/+$/, '');
    }
    return DEFAULT_SERVER_URL;
  }
  if (typeof window !== 'undefined' && /^https?:$/i.test(window.location.protocol)) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return DEFAULT_SERVER_URL;
}

/**
 * Safely build a canonical Universal Link / deep-open URL for a Controlled Node
 * compatible with `native-deep-link.ts`, returning `null` if `nodeId` is absent
 * or non-canonical (so UI components never throw during render).
 *
 * - `'remote-desktop'`: `<origin>/open?action=remote-desktop&target=<nodeId>`
 * - `'cite'`: `<origin>/open?action=session&quoteNode=<nodeId>`
 */
export function tryBuildControlledNodeDirectLink(
  nodeId: string | null | undefined,
  mode: 'remote-desktop' | 'cite' = 'remote-desktop',
  origin?: string,
): string | null {
  if (typeof nodeId !== 'string') return null;
  const cleanId = nodeId.trim();
  if (!isControlledNodeId(cleanId)) return null;
  const url = new URL('/open', `${resolveDirectLinkOrigin(origin)}/`);
  if (mode === 'cite') {
    url.searchParams.set('action', 'session');
    url.searchParams.set('quoteNode', cleanId);
  } else {
    url.searchParams.set('action', 'remote-desktop');
    url.searchParams.set('target', cleanId);
  }
  return url.toString();
}

export function buildControlledNodeDirectLink(
  nodeId: string,
  mode: 'remote-desktop' | 'cite' = 'remote-desktop',
  origin?: string,
): string {
  const url = tryBuildControlledNodeDirectLink(nodeId, mode, origin);
  if (!url) {
    throw new Error(`Invalid controlled node id: ${nodeId}`);
  }
  return url;
}

/**
 * Safely build a canonical Universal Link / deep-open URL for citing an Alias
 * (`<origin>/open?action=session&quoteAlias=<name>`), returning `null` for
 * invalid/empty names. Strictly encodes the alias name only — NEVER the secret value.
 */
export function tryBuildAliasDirectLink(aliasName: string | null | undefined, origin?: string): string | null {
  if (typeof aliasName !== 'string') return null;
  const cleanName = aliasName.normalize('NFC').trim();
  if (!cleanName || validateAliasName(cleanName) !== null) return null;
  const url = new URL('/open', `${resolveDirectLinkOrigin(origin)}/`);
  url.searchParams.set('action', 'session');
  url.searchParams.set('quoteAlias', cleanName);
  return url.toString();
}

export function buildAliasDirectLink(aliasName: string, origin?: string): string {
  const url = tryBuildAliasDirectLink(aliasName, origin);
  if (!url) {
    throw new Error(`Invalid alias name: ${aliasName}`);
  }
  return url;
}
