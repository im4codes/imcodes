import path from 'node:path';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export const PC_APP_DEEP_LINK_CHANNELS = Object.freeze({
  consumeLaunchUrl: 'imcodes:pc-deep-link:consume-launch',
  openEvent: 'imcodes:pc-deep-link:open',
} as const);

export const PC_APP_PROTOCOL_SCHEME = 'imcodes';
export const PC_APP_DEEP_LINK_MAX_AGE_MS = 10 * 60 * 1000;
const PC_APP_DEEP_LINK_MAX_URL_LENGTH = 40 * 1024;
const DEFAULT_UNIVERSAL_LINK_HOST = 'app.im.codes';
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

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

export type PcAppDeepLinkSource = 'launch' | 'open';

export interface ValidatedPcAppDeepLink {
  rawUrl: string;
  targetOrigin: string | null;
}

export interface PcAppProtocolAppLike {
  setAsDefaultProtocolClient?: (
    protocol: string,
    path?: string,
    args?: string[],
  ) => boolean;
}

export interface PcAppDeepLinkWindowLike {
  isDestroyed(): boolean;
  webContents: {
    send?(channel: string, ...args: unknown[]): void;
  };
}

export interface PcAppDeepLinkControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  getTrustedOrigins: () => ReadonlySet<string>;
  getLastOrigin: () => string | null;
  getFirstSavedOrigin: () => string | null;
  getCurrentTrustedOrigin: () => string | null;
  getMainWindow: () => PcAppDeepLinkWindowLike | null;
  focusWindow: () => Promise<unknown>;
  selectTrustedServer: (origin: string) => Promise<string>;
  now?: () => number;
  maxAgeMs?: number;
}

export interface PcAppDeepLinkController {
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
  queueInitialUrl: (rawUrl: string) => boolean;
  queueInitialFromArgv: (argv: readonly string[]) => boolean;
  peekPendingTargetOrigin: () => string | null;
  handleExternalUrl: (rawUrl: string, source?: PcAppDeepLinkSource) => Promise<boolean>;
  handleArgv: (argv: readonly string[], source?: PcAppDeepLinkSource) => Promise<boolean>;
  onDidNavigate: (trustedOrigin: string | null) => void;
  onDidFinishLoad: (trustedOrigin: string | null) => void;
  clearPending: () => void;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function hasPathPrefix(pathnameLower: string, prefix: string): boolean {
  return pathnameLower === prefix || pathnameLower.startsWith(`${prefix}/`);
}

function extractPathSegments(pathname: string): string[] {
  return pathname
    .split('/')
    .map((part) => safeDecodeSegment(part))
    .filter((part) => part.length > 0);
}

function sanitizeToken(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function firstQueryToken(params: URLSearchParams, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = sanitizeToken(params.get(key));
    if (value) return value;
  }
  return null;
}

function hasAnyNonEmptyQueryValue(params: URLSearchParams, keys: readonly string[]): boolean {
  for (const key of keys) {
    for (const raw of params.getAll(key)) {
      if (raw.trim().length > 0) return true;
    }
  }
  return false;
}

function isValidRoutePayload(
  routeMode: 'open' | 'remote-desktop-app' | 'native-verb',
  routeVerb: string | null,
  subSegments: readonly string[],
  params: URLSearchParams,
): boolean {
  if (routeMode === 'remote-desktop-app') {
    return true;
  }

  const queryAction = firstQueryToken(params, ['action'])?.toLowerCase() ?? null;
  const pathAction = routeMode === 'native-verb'
    ? routeVerb
    : (queryAction ? null : (sanitizeToken(subSegments[0])?.toLowerCase() ?? null));
  const effectiveAction = queryAction ?? pathAction;
  const positionalArg = routeMode === 'native-verb'
    ? subSegments[0]
    : (queryAction ? subSegments[0] : subSegments[1]);

  if (
    effectiveAction === 'remote-desktop'
    || effectiveAction === 'remote_desktop'
    || effectiveAction === 'rd'
    || effectiveAction === 'remote-desktop-wall'
    || effectiveAction === 'remote_desktop_wall'
    || effectiveAction === 'task-mode'
    || effectiveAction === 'task_mode'
    || effectiveAction === 'tasks'
    || effectiveAction === 'voice'
  ) {
    return true;
  }

  if (effectiveAction === 'cloud-doc' || effectiveAction === 'cloud_doc' || effectiveAction === 'doc') {
    return Boolean(firstQueryToken(params, ['docId', 'id']) ?? sanitizeToken(positionalArg));
  }

  if (
    effectiveAction === null
    || effectiveAction === 'open'
    || effectiveAction === 'session'
    || effectiveAction === 'input'
  ) {
    const serverId = firstQueryToken(params, ['serverId', 'server']);
    const sessionName = firstQueryToken(params, ['session', 'sessionName', 'target'])
      ?? (effectiveAction === 'session' ? sanitizeToken(positionalArg) : null);
    const hasPrefill = hasAnyNonEmptyQueryValue(params, ['prefill', 'text', 'input', 'quote', 'q']);
    const hasCitation = hasAnyNonEmptyQueryValue(params, [
      'quoteNode', 'quoteNodes', 'node', 'nodes',
      'quoteAlias', 'quoteAliases', 'alias', 'aliases',
      'quoteDoc', 'quoteDocs', 'cloudDoc',
    ]);
    const hasMountRd = Boolean(firstQueryToken(params, ['mountRemoteDesktop', 'openRemoteDesktop', 'remoteDesktop']));
    return Boolean(serverId || sessionName || hasPrefill || hasCitation || hasMountRd);
  }

  return false;
}

/**
 * Validate and normalize an incoming external URL for the PC App in fail-closed mode.
 * Rejects malformed URLs, control characters, embedded credentials, reserved mobile/auth
 * routes, arbitrary/untrusted HTTP(S) hosts, and unknown route verbs.
 */
export function filterPcAppDeepLinkUrl(
  rawUrl: unknown,
  trustedOrigins: ReadonlySet<string>,
): ValidatedPcAppDeepLink | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > PC_APP_DEEP_LINK_MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.username || url.password) {
    return null;
  }

  const protocol = url.protocol.toLowerCase();
  const pathnameLower = url.pathname.toLowerCase();
  const segments = extractPathSegments(url.pathname);

  let routeMode: 'open' | 'remote-desktop-app' | 'native-verb';
  let routeVerb: string | null = null;
  let subSegments: string[] = [];
  let targetOrigin: string | null = null;

  if (protocol === `${PC_APP_PROTOCOL_SCHEME}:`) {
    const hostLower = url.hostname.toLowerCase();
    if (hostLower) {
      if (RESERVED_NATIVE_HOSTS.has(hostLower)) {
        return null;
      }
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
        const canonicalOrigin = `https://${DEFAULT_UNIVERSAL_LINK_HOST}`;
        targetOrigin = trustedOrigins.has(canonicalOrigin) ? canonicalOrigin : null;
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
      if (!first || RESERVED_NATIVE_HOSTS.has(first)) {
        return null;
      }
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
    if (!trustedOrigins.has(url.origin)) {
      return null;
    }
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
    targetOrigin = url.origin;
  } else {
    return null;
  }

  if (!isValidRoutePayload(routeMode, routeVerb, subSegments, url.searchParams)) {
    return null;
  }

  return { rawUrl: trimmed, targetOrigin };
}

/**
 * Extract the last valid PC App deep-link candidate from CLI/second-instance `argv`.
 */
export function extractDeepLinkFromArgv(
  argv: readonly string[],
  trustedOrigins: ReadonlySet<string>,
): ValidatedPcAppDeepLink | null {
  let match: ValidatedPcAppDeepLink | null = null;
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    const trimmed = arg.trim();
    if (!trimmed || trimmed.startsWith('-')) continue;
    const candidate = filterPcAppDeepLinkUrl(trimmed, trustedOrigins);
    if (candidate) {
      match = candidate;
    }
  }
  return match;
}

/**
 * Register `imcodes://` as default protocol handler without crashing if restricted by OS/sandbox.
 */
export function registerPcAppProtocolClient(
  appApi: PcAppProtocolAppLike | null | undefined,
  defaultApp: boolean,
  argv: readonly string[],
  execPath: string,
): boolean {
  if (!appApi || typeof appApi.setAsDefaultProtocolClient !== 'function') {
    return false;
  }
  try {
    if (defaultApp && argv.length >= 2 && typeof argv[1] === 'string' && argv[1].length > 0) {
      return Boolean(
        appApi.setAsDefaultProtocolClient(PC_APP_PROTOCOL_SCHEME, execPath, [path.resolve(argv[1])]),
      );
    }
    return Boolean(appApi.setAsDefaultProtocolClient(PC_APP_PROTOCOL_SCHEME));
  } catch {
    return false;
  }
}

interface PendingPcAppDeepLink {
  rawUrl: string;
  targetOrigin: string | null;
  capturedAt: number;
}

/**
 * Coordinate PC App deep-link validation, trusted server selection, cold-launch queuing,
 * warm window delivery, and top-frame HTTPS-only `consumeLaunchUrl()` IPC handoff.
 */
export function createPcAppDeepLinkController(
  deps: PcAppDeepLinkControllerDeps,
): PcAppDeepLinkController {
  const now = deps.now ?? (() => Date.now());
  const maxAgeMs = Math.max(1_000, deps.maxAgeMs ?? PC_APP_DEEP_LINK_MAX_AGE_MS);

  let registeredIpc: PcAppIpcMainLike | null = null;
  let pendingLaunch: PendingPcAppDeepLink | null = null;
  let loadedOrigin: string | null = null;

  const isExpired = (entry: PendingPcAppDeepLink): boolean => {
    const delta = now() - entry.capturedAt;
    return delta > maxAgeMs || delta < -60_000;
  };

  const resolveDesiredOrigin = (parsed: ValidatedPcAppDeepLink): string | null => {
    if (parsed.targetOrigin) {
      return parsed.targetOrigin;
    }
    return deps.getCurrentTrustedOrigin() ?? deps.getLastOrigin() ?? deps.getFirstSavedOrigin();
  };

  const storePending = (parsed: ValidatedPcAppDeepLink, targetOrigin: string | null): void => {
    pendingLaunch = {
      rawUrl: parsed.rawUrl,
      targetOrigin,
      capturedAt: now(),
    };
  };

  const queueInitialUrl = (rawUrl: string): boolean => {
    const parsed = filterPcAppDeepLinkUrl(rawUrl, deps.getTrustedOrigins());
    if (!parsed) return false;
    storePending(parsed, resolveDesiredOrigin(parsed));
    return true;
  };

  const queueInitialFromArgv = (argv: readonly string[]): boolean => {
    const parsed = extractDeepLinkFromArgv(argv, deps.getTrustedOrigins());
    if (!parsed) return false;
    storePending(parsed, resolveDesiredOrigin(parsed));
    return true;
  };

  const peekPendingTargetOrigin = (): string | null => {
    if (!pendingLaunch) return null;
    if (isExpired(pendingLaunch)) {
      pendingLaunch = null;
      return null;
    }
    return pendingLaunch.targetOrigin;
  };

  const handleExternalUrl = async (
    rawUrl: string,
    source: PcAppDeepLinkSource = 'open',
  ): Promise<boolean> => {
    const parsed = filterPcAppDeepLinkUrl(rawUrl, deps.getTrustedOrigins());
    if (!parsed) return false;

    const desiredOrigin = resolveDesiredOrigin(parsed);
    if (source === 'launch') {
      storePending(parsed, desiredOrigin);
      const current = deps.getCurrentTrustedOrigin();
      if (desiredOrigin && current !== desiredOrigin && deps.getMainWindow()) {
        loadedOrigin = null;
        await deps.selectTrustedServer(desiredOrigin);
      }
      return true;
    }

    await deps.focusWindow();
    const current = deps.getCurrentTrustedOrigin();

    if (desiredOrigin && current !== desiredOrigin) {
      storePending(parsed, desiredOrigin);
      loadedOrigin = null;
      await deps.selectTrustedServer(desiredOrigin);
      return true;
    }

    const win = deps.getMainWindow();
    if (current && loadedOrigin === current && win && !win.isDestroyed()) {
      // Warm delivery to an already-loaded trusted page supersedes any unconsumed cold launch.
      pendingLaunch = null;
      win.webContents.send?.(PC_APP_DEEP_LINK_CHANNELS.openEvent, parsed.rawUrl);
      return true;
    }

    storePending(parsed, desiredOrigin);
    return true;
  };

  const handleArgv = async (
    argv: readonly string[],
    source: PcAppDeepLinkSource = 'open',
  ): Promise<boolean> => {
    const parsed = extractDeepLinkFromArgv(argv, deps.getTrustedOrigins());
    if (!parsed) return false;
    return handleExternalUrl(parsed.rawUrl, source);
  };

  const handleConsumeLaunchUrl = async (
    event: PcAppIpcInvokeEventLike,
  ): Promise<string | null> => {
    if (!deps.isTrustedSender(event)) {
      return null;
    }
    if (!pendingLaunch) {
      return null;
    }
    if (isExpired(pendingLaunch)) {
      pendingLaunch = null;
      return null;
    }
    const current = deps.getCurrentTrustedOrigin();
    if (!current) {
      return null;
    }
    if (pendingLaunch.targetOrigin !== null && pendingLaunch.targetOrigin !== current) {
      pendingLaunch = null;
      return null;
    }
    const rawUrl = pendingLaunch.rawUrl;
    pendingLaunch = null;
    return rawUrl;
  };

  const onDidNavigate = (trustedOrigin: string | null): void => {
    loadedOrigin = null;
    if (
      pendingLaunch
      && pendingLaunch.targetOrigin !== null
      && trustedOrigin !== null
      && pendingLaunch.targetOrigin !== trustedOrigin
    ) {
      pendingLaunch = null;
    }
  };

  const onDidFinishLoad = (trustedOrigin: string | null): void => {
    loadedOrigin = trustedOrigin;
  };

  const clearPending = (): void => {
    pendingLaunch = null;
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    ipcMain.removeHandler?.(PC_APP_DEEP_LINK_CHANNELS.consumeLaunchUrl);
    if (registeredIpc === ipcMain) {
      registeredIpc = null;
    }
  };

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (registeredIpc && registeredIpc !== ipcMain) {
      unregisterIpc(registeredIpc);
    }
    ipcMain.removeHandler?.(PC_APP_DEEP_LINK_CHANNELS.consumeLaunchUrl);
    ipcMain.handle(PC_APP_DEEP_LINK_CHANNELS.consumeLaunchUrl, handleConsumeLaunchUrl);
    registeredIpc = ipcMain;
  };

  return {
    registerIpc,
    unregisterIpc,
    queueInitialUrl,
    queueInitialFromArgv,
    peekPendingTargetOrigin,
    handleExternalUrl,
    handleArgv,
    onDidNavigate,
    onDidFinishLoad,
    clearPending,
  };
}
