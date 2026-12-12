import { buildMachineComposerReference, isValidMachineName, nfc } from '@shared/machine-reference.js';
import { buildAliasMarker, isValidMarkerName } from '@shared/alias-types.js';
import { formatCloudDocCitation, sanitizeCloudDocCitationId } from '@shared/cloud-docs.js';
import { QR_AUTH_ROUTE_PATH, parseQrAuthPayload } from '@shared/anonymous-qr-auth.js';
import { getPcAppBridge, type PcAppDeepLinkBridge } from './native-platform.js';

export const DEFAULT_UNIVERSAL_LINK_HOST = 'app.im.codes';
export const EXTERNAL_DEEP_LINK_MAX_ID_LENGTH = 256;
export const EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH = 32 * 1024;
export const PENDING_EXTERNAL_DEEP_LINK_STORAGE_KEY = 'imcodes:pending_external_deep_link';
export const PENDING_EXTERNAL_DEEP_LINK_MAX_AGE_MS = 10 * 60 * 1000;
const PENDING_EXTERNAL_DEEP_LINK_MAX_URL_LENGTH = 40 * 1024;

export type ExternalDeepLinkCaptureSource = 'launch' | 'open' | 'web';
export type ExternalDeepLinkRawHandlerResult = boolean | 'deferred' | void;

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
  | { kind: 'cloud_doc'; docId: string }
  | { kind: 'qr_auth'; sessionId: string; qrSecret: string };

export interface ParseExternalDeepLinkOptions {
  allowedHosts?: readonly string[];
  currentOrigin?: string | null;
  /** Exact HTTP(S) origin of the active API server (used by QR auth links). */
  apiOrigin?: string | null;
  /** Defer HTTPS host allowlist enforcement until native server configuration hydrates. */
  deferHostTrustCheck?: boolean;
}

export interface PersistedPendingWebDeepLink {
  rawUrl: string;
  savedAt: number;
  boundUserId: string | null;
  boundBaseUrl: string | null;
}

export interface CapacitorAppDeepLinkApi {
  getLaunchUrl?: () => Promise<{ url?: string | null } | null | undefined>;
  addListener?: (
    eventName: 'appUrlOpen',
    listenerFunc: (event: { url?: string | null }) => void,
  ) => Promise<{ remove: () => Promise<void> | void }> | { remove: () => Promise<void> | void };
}

export type PcAppDeepLinkApi = PcAppDeepLinkBridge;

export interface InstallExternalDeepLinkOptions {
  isNative: boolean;
  allowedHosts?: readonly string[];
  currentHref?: string | null;
  currentOrigin?: string | null;
  apiOrigin?: string | null;
  loadCapacitorApp?: () => Promise<CapacitorAppDeepLinkApi | null>;
  loadPcAppDeepLink?: () => PcAppDeepLinkApi | null;
  onRawUrl?: (rawUrl: string, source: ExternalDeepLinkCaptureSource) => ExternalDeepLinkRawHandlerResult;
  onIntent?: (intent: ExternalDeepLinkIntent, sourceUrl: string) => void;
  onHandledWebHref?: () => void;
}

const RESERVED_NATIVE_HOSTS = new Set([
  'auth',
  'password-setup',
  'share-inbox',
  'pro-voice',
  'pro-session',
  'pro-task',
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

let nativeLaunchCheckStarted = false;
let nativeLaunchCheckSettled = false;
let pendingUnconsumedLaunchUrl: string | null = null;
let hasReceivedActiveExternalOpen = false;
let activeNativeSubscriber: {
  disposed: boolean;
  emit: (rawUrl: string, source: ExternalDeepLinkCaptureSource) => boolean | 'deferred';
} | null = null;
const earlyAppUrlOpenUrls = new Set<string>();

/** Reset launch-URL deduplication state between unit tests. */
export function __resetExternalDeepLinkStateForTests(): void {
  nativeLaunchCheckStarted = false;
  nativeLaunchCheckSettled = false;
  pendingUnconsumedLaunchUrl = null;
  hasReceivedActiveExternalOpen = false;
  activeNativeSubscriber = null;
  earlyAppUrlOpenUrls.clear();
  clearPendingWebDeepLink();
}

/**
 * Commit that a validated warm external `appUrlOpen` intent has taken precedence over startup
 * launch arbitration so any still-in-flight or stashed cold `getLaunchUrl()` result is ignored.
 */
export function markExternalLaunchSuperseded(): void {
  hasReceivedActiveExternalOpen = true;
  pendingUnconsumedLaunchUrl = null;
  earlyAppUrlOpenUrls.clear();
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

function resolveHttpOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolve the authoritative HTTP(S) API origin used to verify HTTP(S) QR auth deep links.
 * Prefers the explicitly configured server URL (native/PC App/custom API base) and falls back
 * to a valid HTTP(S) browser `window.location.origin` when using same-origin Web hosting.
 */
export function resolveExternalDeepLinkApiOrigin(
  configuredServerUrl?: string | null,
  fallbackWebOrigin?: string | null,
): string | null {
  return resolveHttpOrigin(configuredServerUrl) ?? resolveHttpOrigin(fallbackWebOrigin);
}

/** True when `rawUrl` is an HTTP(S) QR auth link whose origin must match the configured API origin. */
export function isHttpQrAuthDeepLink(rawUrl: string): boolean {
  return Boolean(typeof rawUrl === 'string' && parseQrAuthPayload(rawUrl.trim())?.origin);
}

function isTrustedQrHttpUrl(url: URL, options?: ParseExternalDeepLinkOptions): boolean {
  if (options?.deferHostTrustCheck) {
    return url.protocol === 'https:' || url.protocol === 'http:';
  }
  if (options && 'apiOrigin' in options) {
    const apiOrigin = resolveHttpOrigin(options.apiOrigin);
    return apiOrigin !== null && url.origin === apiOrigin;
  }
  const currentOrigin = resolveHttpOrigin(options?.currentOrigin);
  if (currentOrigin) {
    return url.origin === currentOrigin;
  }
  if (options?.allowedHosts?.length) {
    return false;
  }
  return url.protocol === 'https:' && url.host.toLowerCase() === DEFAULT_UNIVERSAL_LINK_HOST;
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

  const urlHost = url.host.toLowerCase();
  if (options?.deferHostTrustCheck) {
    // Allow HTTPS and non-app.im.codes HTTP candidates while native server URL config is still loading;
    // full trusted-host verification always runs before dispatch once config is ready.
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && url.hostname.toLowerCase() !== DEFAULT_UNIVERSAL_LINK_HOST;
  }

  if (url.protocol !== 'https:') return false;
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

function isSupportedPendingWebPathname(pathnameLower: string): boolean {
  return hasPathPrefix(pathnameLower, '/open') || pathnameLower === QR_AUTH_ROUTE_PATH;
}

/**
 * Persist a same-origin, same-tab pending `/open?...` or `/qr-auth?...` deep link across login reloads / OAuth redirects.
 * Rejects oversized, invalid, or cross-origin URLs so untrusted data is never stored.
 */
export function persistPendingWebDeepLink(
  rawUrl: string,
  boundUserId: string | null = null,
  boundBaseUrl: string | null = null,
  savedAt: number = Date.now(),
): void {
  if (typeof sessionStorage === 'undefined' || typeof window === 'undefined') return;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > PENDING_EXTERNAL_DEEP_LINK_MAX_URL_LENGTH) {
    return;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin !== window.location.origin || !isSupportedPendingWebPathname(parsed.pathname.toLowerCase())) {
      return;
    }
    const payload: PersistedPendingWebDeepLink = {
      rawUrl,
      savedAt,
      boundUserId: boundUserId ?? null,
      boundBaseUrl: boundBaseUrl ?? null,
    };
    sessionStorage.setItem(PENDING_EXTERNAL_DEEP_LINK_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / security / URL parse errors.
  }
}

/** Read and validate a still-fresh same-origin pending web deep link from current-tab sessionStorage. */
export function peekPendingWebDeepLink(now: number = Date.now()): PersistedPendingWebDeepLink | null {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(PENDING_EXTERNAL_DEEP_LINK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPendingWebDeepLink> | null;
    if (
      !parsed
      || typeof parsed.rawUrl !== 'string'
      || parsed.rawUrl.length === 0
      || parsed.rawUrl.length > PENDING_EXTERNAL_DEEP_LINK_MAX_URL_LENGTH
      || typeof parsed.savedAt !== 'number'
      || !Number.isFinite(parsed.savedAt)
      || now - parsed.savedAt > PENDING_EXTERNAL_DEEP_LINK_MAX_AGE_MS
      || now - parsed.savedAt < -60_000
    ) {
      clearPendingWebDeepLink();
      return null;
    }
    if (typeof window !== 'undefined') {
      const url = new URL(parsed.rawUrl);
      if (url.origin !== window.location.origin || !isSupportedPendingWebPathname(url.pathname.toLowerCase())) {
        clearPendingWebDeepLink();
        return null;
      }
    }
    return {
      rawUrl: parsed.rawUrl,
      savedAt: parsed.savedAt,
      boundUserId: typeof parsed.boundUserId === 'string' && parsed.boundUserId ? parsed.boundUserId : null,
      boundBaseUrl: typeof parsed.boundBaseUrl === 'string' && parsed.boundBaseUrl ? parsed.boundBaseUrl : null,
    };
  } catch {
    clearPendingWebDeepLink();
    return null;
  }
}

/** Clear any pending web deep-link handoff stored in current-tab sessionStorage. */
export function clearPendingWebDeepLink(): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.removeItem(PENDING_EXTERNAL_DEEP_LINK_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions.
  }
}

/**
 * True when an initial browser href points at `/open` or `/qr-auth` deep-link web fallback paths.
 */
export function isWebExternalDeepLinkHref(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const protocol = parsed.protocol.toLowerCase();
    return protocol === 'imcodes:' || isSupportedPendingWebPathname(parsed.pathname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * True when `rawUrl` matches an external deep-link route shape and action (excluding
 * reserved auth/Pro/share routes), before checking runtime HTTP host allowlists.
 */
export function isExternalDeepLinkRouteCandidate(rawUrl: string): boolean {
  return parseExternalDeepLink(rawUrl, { deferHostTrustCheck: true }) !== null;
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

  const qrPayload = parseQrAuthPayload(trimmed);
  if (qrPayload) {
    if (qrPayload.origin && !isTrustedQrHttpUrl(url, options)) {
      return null;
    }
    return {
      kind: 'qr_auth',
      sessionId: qrPayload.sessionId,
      qrSecret: qrPayload.qrSecret,
    };
  }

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
  const serverId = firstQueryId(params, ['serverId', 'server']);
  const dedicatedSessionName = firstQueryId(params, ['session', 'sessionName']);
  const rawPrefill = firstQueryPrefill(params, ['prefill', 'text', 'input', 'quote', 'q']);
  const citationText = buildQueryCitationPrefill(params);
  const prefill = mergeCitationAndPrefill(citationText, rawPrefill);
  const explicitMountRd = firstQueryId(params, ['mountRemoteDesktop', 'openRemoteDesktop', 'remoteDesktop']);

  if (routeMode === 'remote-desktop-app') {
    if (queryAction === 'remote-desktop-wall' || queryAction === 'remote_desktop_wall') {
      return { kind: 'remote_desktop_wall' };
    }
    const targetId = explicitMountRd
      ?? firstQueryId(params, ['target', 'machine', 'serverId', 'nodeId', 'id'])
      ?? sanitizeIdValue(subSegments[0]);
    if (dedicatedSessionName || prefill) {
      return {
        kind: 'session',
        serverId,
        sessionName: dedicatedSessionName,
        prefill,
        mountRemoteDesktopTargetId: targetId,
      };
    }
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
    const targetId = explicitMountRd
      ?? firstQueryId(params, ['target', 'machine', 'serverId', 'nodeId', 'id'])
      ?? sanitizeIdValue(positionalArg);
    if (dedicatedSessionName || prefill) {
      return {
        kind: 'session',
        serverId,
        sessionName: dedicatedSessionName,
        prefill,
        mountRemoteDesktopTargetId: targetId,
      };
    }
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
    const sessionName = firstQueryId(params, ['session', 'sessionName', 'target'])
      ?? (effectiveAction === 'session' ? sanitizeIdValue(positionalArg) : null);
    if (explicitMountRd && effectiveAction === null && !serverId && !sessionName && !prefill) {
      return { kind: 'remote_desktop', targetId: explicitMountRd };
    }
    if (!serverId && !sessionName && !prefill && !explicitMountRd) return null;
    return {
      kind: 'session',
      serverId,
      sessionName,
      prefill,
      mountRemoteDesktopTargetId: explicitMountRd,
    };
  }

  return null;
}

function defaultLoadCapacitorAppBox(): Promise<{ app: CapacitorAppDeepLinkApi | null }> {
  return import('@capacitor/app')
    .then((mod) => ({ app: (mod?.App ?? null) as CapacitorAppDeepLinkApi | null }))
    .catch(() => ({ app: null }));
}

function defaultLoadPcAppDeepLink(): PcAppDeepLinkApi | null {
  const bridge = getPcAppBridge()?.deepLink;
  if (bridge && (typeof bridge.consumeLaunchUrl === 'function' || typeof bridge.subscribe === 'function')) {
    return bridge;
  }
  const winBridge = (globalThis as { imcodesPcDeepLink?: PcAppDeepLinkApi }).imcodesPcDeepLink;
  if (
    winBridge
    && typeof winBridge === 'object'
    && (typeof winBridge.consumeLaunchUrl === 'function' || typeof winBridge.subscribe === 'function')
  ) {
    return winBridge;
  }
  return null;
}

interface ExternalDeepLinkRuntimeAdapter {
  subscribe?: (onUrl: (rawUrl: unknown) => void) => Promise<{ remove: () => Promise<void> | void } | null>;
  consumeLaunchUrl?: () => Promise<unknown>;
}

/**
 * Subscribe to Capacitor `appUrlOpen` or Electron PC App `imcodesPcDeepLink`,
 * check cold-launch URL at most once per process, and inspect initial web `/open?...` fallback.
 * Raw URLs are passed to `onRawUrl` (or parsed immediately if `onIntent` is provided)
 * without throwing when native or desktop APIs fail.
 */
export function installExternalDeepLinkListener(options: InstallExternalDeepLinkOptions): () => void {
  let disposed = false;
  let listenerHandle: { remove: () => Promise<void> | void } | null = null;
  const parseOptions: ParseExternalDeepLinkOptions = {
    allowedHosts: options.allowedHosts,
    currentOrigin: options.currentOrigin,
    ...(options.apiOrigin !== undefined ? { apiOrigin: options.apiOrigin } : {}),
  };

  const emitRaw = (rawUrl: string, source: ExternalDeepLinkCaptureSource): boolean | 'deferred' => {
    let rawOutcome: boolean | 'deferred' = true;
    if (options.onRawUrl) {
      const accepted = options.onRawUrl(rawUrl, source);
      if (accepted === false) return false;
      if (accepted === 'deferred') rawOutcome = 'deferred';
    }
    if (options.onIntent) {
      const intent = parseExternalDeepLink(rawUrl, parseOptions);
      if (!intent) return false;
      options.onIntent(intent, rawUrl);
    }
    if (!options.onRawUrl && !options.onIntent) return false;
    return rawOutcome;
  };

  const pcAppApi = !options.isNative
    ? (options.loadPcAppDeepLink ? options.loadPcAppDeepLink() : defaultLoadPcAppDeepLink())
    : null;
  const usesExternalAdapter = options.isNative || pcAppApi !== null;

  const subscriber = usesExternalAdapter
    ? { disposed: false, emit: emitRaw }
    : null;
  if (subscriber) {
    activeNativeSubscriber = subscriber;
  }

  if (options.currentHref && isWebExternalDeepLinkHref(options.currentHref)) {
    const trimmedHref = options.currentHref.trim();
    if (emitRaw(trimmedHref, 'web')) {
      options.onHandledWebHref?.();
    }
  }

  if (usesExternalAdapter) {
    const loadAdapter = async (): Promise<ExternalDeepLinkRuntimeAdapter | null> => {
      if (options.isNative) {
        const box = options.loadCapacitorApp
          ? await Promise.resolve().then(() => options.loadCapacitorApp!()).then((app) => ({ app }))
          : await defaultLoadCapacitorAppBox();
        const App = box?.app ?? null;
        if (!App) return null;
        return {
          subscribe: typeof App.addListener === 'function'
            ? async (onUrl) => (await App.addListener!('appUrlOpen', (event) => onUrl(event?.url))) ?? null
            : undefined,
          consumeLaunchUrl: typeof App.getLaunchUrl === 'function'
            ? async () => (await App.getLaunchUrl!())?.url
            : undefined,
        };
      }
      if (!pcAppApi) return null;
      return {
        subscribe: typeof pcAppApi.subscribe === 'function'
          ? async (onUrl) => {
              const unsubscribe = pcAppApi.subscribe!((rawUrl) => onUrl(rawUrl));
              return typeof unsubscribe === 'function' ? { remove: unsubscribe } : null;
            }
          : undefined,
        consumeLaunchUrl: typeof pcAppApi.consumeLaunchUrl === 'function'
          ? () => pcAppApi.consumeLaunchUrl!()
          : undefined,
      };
    };

    const handleOpenCandidate = (rawCandidate: unknown): void => {
      if (disposed) return;
      const rawUrl = typeof rawCandidate === 'string' ? rawCandidate.trim() : '';
      if (!rawUrl || !isExternalDeepLinkRouteCandidate(rawUrl)) {
        if (rawUrl) void Promise.resolve(pcAppApi?.ack?.(rawUrl)).catch(() => {});
        return;
      }
      const accepted = emitRaw(rawUrl, 'open');
      void Promise.resolve(pcAppApi?.ack?.(rawUrl)).catch(() => {});
      if (!accepted) return;
      // Only definitively trusted/accepted warm events suppress an in-flight or stashed cold-launch URL;
      // deferred candidates (awaiting native host hydration) must not drop a valid cold launch.
      if (accepted !== 'deferred') {
        hasReceivedActiveExternalOpen = true;
        if (!nativeLaunchCheckSettled) {
          earlyAppUrlOpenUrls.add(rawUrl);
        }
      }
    };

    void Promise.resolve()
      .then(() => loadAdapter())
      .then(async (adapter) => {
        if (disposed || !adapter) return;

        // Subscribe to warm open events on every mount so subsequent opens always arrive.
        if (adapter.subscribe) {
          try {
            const handle = await adapter.subscribe(handleOpenCandidate);
            if (disposed) {
              void Promise.resolve(handle?.remove()).catch(() => {});
              return;
            }
            listenerHandle = handle ?? null;
          } catch {
            // Keep startup non-blocking if listener registration fails.
          }
        }

        // Flush any launch URL captured while no subscriber was active (e.g., StrictMode gap).
        if (pendingUnconsumedLaunchUrl && !disposed) {
          const stashedUrl = pendingUnconsumedLaunchUrl;
          pendingUnconsumedLaunchUrl = null;
          if (!hasReceivedActiveExternalOpen && !earlyAppUrlOpenUrls.has(stashedUrl)) {
            emitRaw(stashedUrl, 'launch');
          }
          nativeLaunchCheckSettled = true;
          earlyAppUrlOpenUrls.clear();
          return;
        }

        // Read cold launch URL AT MOST ONCE per process lifetime; Capacitor iOS keeps
        // ApplicationDelegateProxy.shared.lastURL populated across warm links, and PC App
        // consumes its buffered startup deep link cleanly once.
        if (nativeLaunchCheckStarted || !adapter.consumeLaunchUrl) {
          if (!nativeLaunchCheckStarted) {
            nativeLaunchCheckStarted = true;
            nativeLaunchCheckSettled = true;
            earlyAppUrlOpenUrls.clear();
          }
          return;
        }

        nativeLaunchCheckStarted = true;
        nativeLaunchCheckSettled = false;
        try {
          const launchCandidate = await adapter.consumeLaunchUrl();
          const rawUrl = typeof launchCandidate === 'string' ? launchCandidate.trim() : '';
          if (!rawUrl || !isExternalDeepLinkRouteCandidate(rawUrl)) return;
          if (hasReceivedActiveExternalOpen || earlyAppUrlOpenUrls.has(rawUrl)) return;
          if (activeNativeSubscriber && !activeNativeSubscriber.disposed) {
            activeNativeSubscriber.emit(rawUrl, 'launch');
          } else {
            pendingUnconsumedLaunchUrl = rawUrl;
          }
        } catch {
          // Keep startup non-blocking if launch URL read rejects.
        } finally {
          nativeLaunchCheckSettled = true;
          earlyAppUrlOpenUrls.clear();
        }
      })
      .catch(() => {});
  }

  return () => {
    disposed = true;
    if (subscriber) {
      subscriber.disposed = true;
      if (activeNativeSubscriber === subscriber) {
        activeNativeSubscriber = null;
      }
    }
    const handle = listenerHandle;
    listenerHandle = null;
    if (handle) {
      void Promise.resolve(handle.remove()).catch(() => {});
    }
  };
}
