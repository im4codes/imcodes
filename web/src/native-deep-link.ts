import { buildMachineComposerReference, isValidMachineName, nfc } from '@shared/machine-reference.js';
import { buildAliasMarker, isValidMarkerName } from '@shared/alias-types.js';
import { formatCloudDocCitation, sanitizeCloudDocCitationId } from '@shared/cloud-docs.js';

export const DEFAULT_UNIVERSAL_LINK_HOST = 'app.im.codes';
export const EXTERNAL_DEEP_LINK_MAX_ID_LENGTH = 256;
export const EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH = 32 * 1024;

export type ExternalDeepLinkIntent =
  | { kind: 'remote_desktop'; targetId: string }
  | { kind: 'remote_desktop_wall' }
  | {
      kind: 'session';
      serverId: string | null;
      sessionName: string | null;
      prefill: string | null;
      mountRemoteDesktopTargetId: string | null;
    }
  | { kind: 'task_mode' }
  | { kind: 'voice'; serverId: string | null; sessionName: string | null }
  | { kind: 'cloud_doc'; docId: string };

export interface ParseExternalDeepLinkOptions {
  allowedHosts?: readonly string[];
  currentOrigin?: string | null;
}

export interface CapacitorAppDeepLinkApi {
  getLaunchUrl?: () => Promise<{ url?: string | null } | null | undefined>;
  addListener?: (
    eventName: 'appUrlOpen',
    listenerFunc: (event: { url?: string | null }) => void,
  ) => Promise<{ remove: () => Promise<void> | void }> | { remove: () => Promise<void> | void };
}

export interface InstallExternalDeepLinkOptions {
  isNative: boolean;
  allowedHosts?: readonly string[];
  currentHref?: string | null;
  currentOrigin?: string | null;
  loadCapacitorApp?: () => Promise<CapacitorAppDeepLinkApi | null>;
  onIntent: (intent: ExternalDeepLinkIntent, sourceUrl: string) => void;
  onHandledWebHref?: () => void;
}

const RESERVED_NATIVE_HOSTS = new Set([
  'auth',
  'password-setup',
  'share-inbox',
  'pro-voice',
  'pro-session',
]);

const RESERVED_HTTP_PATH_PREFIXES = [
  '/remote-desktop/access',
  '/doc-share',
  '/api',
  '/webhook',
  '/auth',
  '/login',
  '/register',
];

const CONTROL_CHARS_WITHOUT_WHITESPACE_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const ANY_CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

let consumedLaunchUrl: string | null = null;
let lastDeliveredUrl: string | null = null;
let lastDeliveredAt = 0;

/** Reset launch-URL deduplication state between unit tests. */
export function __resetExternalDeepLinkStateForTests(): void {
  consumedLaunchUrl = null;
  lastDeliveredUrl = null;
  lastDeliveredAt = 0;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function sanitizeIdValue(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > EXTERNAL_DEEP_LINK_MAX_ID_LENGTH) return null;
  if (ANY_CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function truncatePreservingSurrogates(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let end = maxLength;
  const prev = value.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff && end > 0) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizePrefillValue(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(CONTROL_CHARS_WITHOUT_WHITESPACE_RE, '');
  if (!cleaned.trim()) return null;
  const bounded = truncatePreservingSurrogates(cleaned, EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH);
  return bounded.trim() ? bounded : null;
}

function firstQueryId(params: URLSearchParams, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = sanitizeIdValue(params.get(key));
    if (val) return val;
  }
  return null;
}

function firstQueryPrefill(params: URLSearchParams, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = sanitizePrefillValue(params.get(key));
    if (val) return val;
  }
  return null;
}

function collectQueryTokens(params: URLSearchParams, keys: readonly string[]): string[] {
  const tokens: string[] = [];
  for (const key of keys) {
    for (const raw of params.getAll(key)) {
      for (const part of raw.split(',')) {
        const trimmed = part.trim();
        if (trimmed) tokens.push(trimmed);
      }
    }
  }
  return tokens;
}

function buildQueryCitationPrefill(params: URLSearchParams): string | null {
  const parts: string[] = [];
  const seenNodes = new Set<string>();
  for (const candidate of collectQueryTokens(params, ['quoteNode', 'quoteNodes', 'node', 'nodes'])) {
    const normalized = nfc(candidate);
    if (!isValidMachineName(normalized) || seenNodes.has(normalized)) continue;
    seenNodes.add(normalized);
    parts.push(buildMachineComposerReference(normalized));
  }

  const seenAliases = new Set<string>();
  for (const candidate of collectQueryTokens(params, ['quoteAlias', 'quoteAliases', 'alias', 'aliases'])) {
    const normalized = nfc(candidate);
    if (!isValidMarkerName(normalized) || seenAliases.has(normalized)) continue;
    seenAliases.add(normalized);
    parts.push(buildAliasMarker(normalized));
  }

  const seenDocs = new Set<string>();
  for (const candidate of collectQueryTokens(params, ['quoteDoc', 'quoteDocs', 'cloudDoc'])) {
    const cleanId = sanitizeCloudDocCitationId(candidate);
    if (!cleanId || cleanId.length > EXTERNAL_DEEP_LINK_MAX_ID_LENGTH) continue;
    if (/[\s|[\]]/.test(cleanId) || ANY_CONTROL_CHAR_RE.test(cleanId) || seenDocs.has(cleanId)) continue;
    seenDocs.add(cleanId);
    parts.push(formatCloudDocCitation(cleanId, cleanId));
  }

  return parts.length > 0 ? parts.join(' ') : null;
}

function mergeCitationAndPrefill(citationText: string | null, rawPrefill: string | null): string | null {
  if (!citationText) return rawPrefill;
  if (!rawPrefill) {
    return truncatePreservingSurrogates(citationText, EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH);
  }
  const combined = `${citationText} ${rawPrefill}`;
  return truncatePreservingSurrogates(combined, EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH);
}

function hasPathPrefix(pathnameLower: string, prefix: string): boolean {
  return pathnameLower === prefix || pathnameLower.startsWith(`${prefix}/`);
}

function normalizeAllowedHostEntry(entry: string): string | null {
  const trimmed = entry.trim().toLowerCase();
  if (!trimmed || trimmed.includes('*')) return null;
  if (trimmed.includes('://')) {
    try {
      return new URL(trimmed).host.toLowerCase() || null;
    } catch {
      return null;
    }
  }
  const slashIdx = trimmed.indexOf('/');
  return (slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed) || null;
}

function isTrustedHttpUrl(url: URL, options?: ParseExternalDeepLinkOptions): boolean {
  const currentOrigin = options?.currentOrigin?.trim();
  if (currentOrigin) {
    try {
      if (new URL(currentOrigin).origin === url.origin) {
        return true;
      }
    } catch {
      // Ignore malformed currentOrigin option.
    }
  }

  if (url.protocol !== 'https:') return false;
  const urlHost = url.host.toLowerCase();
  const urlHostname = url.hostname.toLowerCase();
  if (urlHost === DEFAULT_UNIVERSAL_LINK_HOST) return true;

  for (const rawEntry of options?.allowedHosts ?? []) {
    const normalized = normalizeAllowedHostEntry(rawEntry);
    if (!normalized) continue;
    if (normalized.includes(':')) {
      if (urlHost === normalized) return true;
    } else if (urlHostname === normalized && !url.port) {
      return true;
    }
  }
  return false;
}

function extractPathSegments(pathname: string): string[] {
  return pathname
    .split('/')
    .map((part) => safeDecodeSegment(part))
    .filter((part) => part.length > 0);
}

/**
 * Extract an external deep-link intent from Universal Links (`https://app.im.codes/...`)
 * or parameterized `imcodes://` URIs while leaving auth/Pro/share routes untouched.
 */
export function parseExternalDeepLink(
  rawUrl: string,
  options?: ParseExternalDeepLinkOptions,
): ExternalDeepLinkIntent | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.username || url.password) return null;

  const protocol = url.protocol.toLowerCase();
  const segments = extractPathSegments(url.pathname);
  const pathnameLower = url.pathname.toLowerCase();

  let routeMode: 'open' | 'remote-desktop-app' | 'native-verb';
  let routeVerb: string | null = null;
  let subSegments: string[] = [];

  if (protocol === 'imcodes:') {
    const hostLower = url.hostname.toLowerCase();
    if (hostLower) {
      if (RESERVED_NATIVE_HOSTS.has(hostLower)) return null;
      if (hostLower === DEFAULT_UNIVERSAL_LINK_HOST) {
        if (RESERVED_HTTP_PATH_PREFIXES.some((prefix) => hasPathPrefix(pathnameLower, prefix))) {
          return null;
        }
        if (hasPathPrefix(pathnameLower, '/remote-desktop/app')) {
          routeMode = 'remote-desktop-app';
          subSegments = segments.slice(2);
        } else if (hasPathPrefix(pathnameLower, '/open')) {
          routeMode = 'open';
          subSegments = segments.slice(1);
        } else {
          return null;
        }
      } else if (hostLower === 'open') {
        routeMode = 'open';
        subSegments = segments;
      } else {
        routeMode = 'native-verb';
        routeVerb = hostLower;
        subSegments = segments;
      }
    } else {
      const first = segments[0]?.toLowerCase() ?? '';
      if (!first || RESERVED_NATIVE_HOSTS.has(first)) return null;
      if (first === 'open') {
        routeMode = 'open';
        subSegments = segments.slice(1);
      } else {
        routeMode = 'native-verb';
        routeVerb = first;
        subSegments = segments.slice(1);
      }
    }
  } else if (protocol === 'https:' || protocol === 'http:') {
    if (!isTrustedHttpUrl(url, options)) return null;
    if (RESERVED_HTTP_PATH_PREFIXES.some((prefix) => hasPathPrefix(pathnameLower, prefix))) {
      return null;
    }
    if (hasPathPrefix(pathnameLower, '/remote-desktop/app')) {
      routeMode = 'remote-desktop-app';
      subSegments = segments.slice(2);
    } else if (hasPathPrefix(pathnameLower, '/open')) {
      routeMode = 'open';
      subSegments = segments.slice(1);
    } else {
      return null;
    }
  } else {
    return null;
  }

  const params = url.searchParams;
  const queryAction = firstQueryId(params, ['action'])?.toLowerCase() ?? null;

  if (routeMode === 'remote-desktop-app') {
    if (queryAction === 'remote-desktop-wall' || queryAction === 'remote_desktop_wall') {
      return { kind: 'remote_desktop_wall' };
    }
    const targetId = firstQueryId(params, ['target', 'machine', 'serverId', 'nodeId', 'id'])
      ?? sanitizeIdValue(subSegments[0]);
    return targetId
      ? { kind: 'remote_desktop', targetId }
      : { kind: 'remote_desktop_wall' };
  }

  const pathAction = routeMode === 'native-verb'
    ? routeVerb
    : (queryAction ? null : (sanitizeIdValue(subSegments[0])?.toLowerCase() ?? null));
  const effectiveAction = queryAction ?? pathAction;
  const positionalArg = routeMode === 'native-verb'
    ? subSegments[0]
    : (queryAction ? subSegments[0] : subSegments[1]);

  if (
    effectiveAction === 'remote-desktop'
    || effectiveAction === 'remote_desktop'
    || effectiveAction === 'rd'
  ) {
    const targetId = firstQueryId(params, ['target', 'machine', 'serverId', 'nodeId', 'id'])
      ?? sanitizeIdValue(positionalArg);
    return targetId
      ? { kind: 'remote_desktop', targetId }
      : { kind: 'remote_desktop_wall' };
  }

  if (effectiveAction === 'remote-desktop-wall' || effectiveAction === 'remote_desktop_wall') {
    return { kind: 'remote_desktop_wall' };
  }

  if (effectiveAction === 'task-mode' || effectiveAction === 'task_mode' || effectiveAction === 'tasks') {
    return { kind: 'task_mode' };
  }

  if (effectiveAction === 'voice') {
    const serverId = firstQueryId(params, ['serverId', 'server']);
    const sessionName = firstQueryId(params, ['session', 'sessionName', 'target'])
      ?? sanitizeIdValue(positionalArg);
    return { kind: 'voice', serverId, sessionName };
  }

  if (effectiveAction === 'cloud-doc' || effectiveAction === 'cloud_doc' || effectiveAction === 'doc') {
    const docId = firstQueryId(params, ['docId', 'id']) ?? sanitizeIdValue(positionalArg);
    return docId ? { kind: 'cloud_doc', docId } : null;
  }

  if (
    effectiveAction === null
    || effectiveAction === 'open'
    || effectiveAction === 'session'
    || effectiveAction === 'input'
  ) {
    const serverId = firstQueryId(params, ['serverId', 'server']);
    const sessionName = firstQueryId(params, ['session', 'sessionName', 'target'])
      ?? (effectiveAction === 'session' ? sanitizeIdValue(positionalArg) : null);
    const rawPrefill = firstQueryPrefill(params, ['prefill', 'text', 'input', 'quote', 'q']);
    const citationText = buildQueryCitationPrefill(params);
    const prefill = mergeCitationAndPrefill(citationText, rawPrefill);
    const mountRemoteDesktopTargetId = firstQueryId(params, ['mountRemoteDesktop', 'openRemoteDesktop']);
    if (!serverId && !sessionName && !prefill && !mountRemoteDesktopTargetId) return null;
    return { kind: 'session', serverId, sessionName, prefill, mountRemoteDesktopTargetId };
  }

  return null;
}

function defaultLoadCapacitorAppBox(): Promise<{ app: CapacitorAppDeepLinkApi | null }> {
  return import('@capacitor/app')
    .then((mod) => ({ app: (mod?.App ?? null) as CapacitorAppDeepLinkApi | null }))
    .catch(() => ({ app: null }));
}

/**
 * Subscribe to Capacitor `appUrlOpen`, check cold-launch URL once, and inspect
 * initial web `/open?...` URL fallback without throwing when native APIs are absent.
 */
export function installExternalDeepLinkListener(options: InstallExternalDeepLinkOptions): () => void {
  let disposed = false;
  let listenerHandle: { remove: () => Promise<void> | void } | null = null;
  const parseOptions: ParseExternalDeepLinkOptions = {
    allowedHosts: options.allowedHosts,
    currentOrigin: options.currentOrigin,
  };

  if (options.currentHref) {
    try {
      const parsedHref = new URL(options.currentHref);
      const pathnameLower = parsedHref.pathname.toLowerCase();
      if (parsedHref.protocol.toLowerCase() === 'imcodes:' || hasPathPrefix(pathnameLower, '/open')) {
        const intent = parseExternalDeepLink(options.currentHref, parseOptions);
        if (intent) {
          options.onIntent(intent, options.currentHref);
          options.onHandledWebHref?.();
        }
      }
    } catch {
      // Ignore malformed currentHref cleanly.
    }
  }

  if (options.isNative) {
    const loadAppBox = options.loadCapacitorApp
      ? () => Promise.resolve()
          .then(() => options.loadCapacitorApp!())
          .then((app) => ({ app }))
      : defaultLoadCapacitorAppBox;
    void Promise.resolve()
      .then(() => loadAppBox())
      .then(async (box) => {
        const App = box?.app ?? null;
        if (disposed || !App) return;
        const deliver = (rawUrl: string) => {
          const now = Date.now();
          if (lastDeliveredUrl === rawUrl && now - lastDeliveredAt < 1500) return;
          const intent = parseExternalDeepLink(rawUrl, parseOptions);
          if (!intent) return;
          lastDeliveredUrl = rawUrl;
          lastDeliveredAt = now;
          options.onIntent(intent, rawUrl);
        };
        if (typeof App.getLaunchUrl === 'function') {
          try {
            const launch = await App.getLaunchUrl();
            if (disposed) return;
            const rawUrl = typeof launch?.url === 'string' ? launch.url.trim() : '';
            if (rawUrl && rawUrl !== consumedLaunchUrl) {
              consumedLaunchUrl = rawUrl;
              deliver(rawUrl);
            }
          } catch {
            // Keep startup non-blocking if getLaunchUrl rejects.
          }
        }
        if (disposed || typeof App.addListener !== 'function') return;
        try {
          const handle = await App.addListener('appUrlOpen', (event) => {
            if (disposed) return;
            const rawUrl = typeof event?.url === 'string' ? event.url.trim() : '';
            if (!rawUrl) return;
            deliver(rawUrl);
          });
          if (disposed) {
            void Promise.resolve(handle?.remove()).catch(() => {});
            return;
          }
          listenerHandle = handle ?? null;
        } catch {
          // Keep startup non-blocking if listener registration fails.
        }
      })
      .catch(() => {});
  }

  return () => {
    disposed = true;
    const handle = listenerHandle;
    listenerHandle = null;
    if (handle) {
      void Promise.resolve(handle.remove()).catch(() => {});
    }
  };
}
