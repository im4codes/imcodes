import path from 'node:path';

export const MAIN_WINDOW_WEB_PREFERENCES = Object.freeze({
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
  webviewTag: false,
} as const);

export type WindowOpenWebPreferences = typeof MAIN_WINDOW_WEB_PREFERENCES & { preload?: string };

export interface ChildBrowserWindowOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  autoHideMenuBar: boolean;
  webPreferences: WindowOpenWebPreferences;
}

export type WindowOpenHandlerResult =
  | { action: 'deny' }
  | {
      action: 'allow';
      overrideBrowserWindowOptions?: ChildBrowserWindowOptions;
    };

export function buildChildWindowWebPreferences(preloadPath?: string): WindowOpenWebPreferences {
  return preloadPath
    ? { ...MAIN_WINDOW_WEB_PREFERENCES, preload: preloadPath }
    : { ...MAIN_WINDOW_WEB_PREFERENCES };
}

export function buildChildWindowOptions(preloadPath?: string): ChildBrowserWindowOptions {
  return {
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 560,
    autoHideMenuBar: true,
    webPreferences: buildChildWindowWebPreferences(preloadPath),
  };
}

export const DEFAULT_EXTERNAL_DOCS_HOSTS = [
  'docs.im.codes',
  'github.com',
  'docs.github.com',
] as const;

const INTERNAL_VIRTUAL_HOSTS = new Set([
  'imcodes-welcome.local',
  'imcodes-prompt.local',
]);

export const ALLOWED_WEB_PERMISSIONS = new Set<string>([
  'clipboard-read',
  'clipboard-sanitized-write',
  'clipboard-write',
  'media',
  'fullscreen',
  'keyboardLock',
  'notifications',
  'loopback-network',
  'local-network-access',
]);

function parseHttpOrigin(rawUrl: string): { protocol: 'http:' | 'https:'; origin: string } | null {
  if (!rawUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (!parsed.origin || parsed.origin === 'null') {
    return null;
  }
  return { protocol: parsed.protocol, origin: parsed.origin };
}

/**
 * Navigation / redirect target must stay strictly on the currently active
 * trusted origin. Switching servers happens only via main's `selectServer()`.
 */
export function isSameActiveOrigin(
  rawUrl: string,
  activeOrigin: string | null,
  trustedOrigins: ReadonlySet<string>,
): boolean {
  if (!activeOrigin || !trustedOrigins.has(activeOrigin)) return false;
  const parsed = parseHttpOrigin(rawUrl);
  if (!parsed) return false;
  return parsed.origin === activeOrigin && trustedOrigins.has(parsed.origin);
}

/**
 * Same-origin `/api/downloads/` links must open externally in the system browser
 * rather than opening a blank child BrowserWindow inside Electron.
 */
export function isSameOriginDownloadUrl(
  rawUrl: string,
  activeOrigin: string | null,
  trustedOrigins: ReadonlySet<string>,
): boolean {
  if (!isSameActiveOrigin(rawUrl, activeOrigin, trustedOrigins)) return false;
  try {
    return new URL(rawUrl).pathname.startsWith('/api/downloads/');
  } catch {
    return false;
  }
}

export interface TopLevelFrameLike {
  url?: unknown;
  parent?: unknown;
  top?: unknown;
  detached?: unknown;
  isDestroyed?: () => boolean;
}

/**
 * Shared IPC sender guard enforcing top-level main-frame identity and non-empty
 * active-origin URLs on both the WebContents and the invoking frame.
 */
export function isTrustedTopLevelFrameEvent(params: {
  sender: unknown;
  senderFrame: TopLevelFrameLike | null | undefined;
  activeOrigin: string | null;
  trustedOrigins: ReadonlySet<string>;
  senderUrl: string;
}): boolean {
  const { sender, senderFrame, activeOrigin, trustedOrigins, senderUrl } = params;
  if (!sender || typeof sender !== 'object') return false;
  if (
    typeof (sender as { isDestroyed?: unknown }).isDestroyed === 'function'
    && (sender as { isDestroyed: () => boolean }).isDestroyed()
  ) {
    return false;
  }
  if (!activeOrigin || !trustedOrigins.has(activeOrigin)) return false;
  if (!senderUrl || !isSameActiveOrigin(senderUrl, activeOrigin, trustedOrigins)) return false;
  if (!senderFrame || typeof senderFrame !== 'object') return false;
  if (senderFrame.detached === true) return false;
  if (typeof senderFrame.isDestroyed === 'function' && senderFrame.isDestroyed()) return false;
  const frameUrl = typeof senderFrame.url === 'string' ? senderFrame.url : '';
  if (!frameUrl || !isSameActiveOrigin(frameUrl, activeOrigin, trustedOrigins)) return false;
  if (senderFrame.parent != null) return false;
  if (senderFrame.top !== undefined && senderFrame.top !== senderFrame) return false;
  if ('mainFrame' in sender) {
    let mainFrame: unknown;
    try {
      mainFrame = (sender as { mainFrame?: unknown }).mainFrame;
    } catch {
      return false;
    }
    if (!mainFrame || senderFrame !== mainFrame) return false;
  }
  return true;
}

/**
 * External-link policy for opening URLs in the system default browser (§4.7):
 * - Permits valid `https:` and `http:` URLs with a non-empty host and no embedded credentials.
 * - Rejects dangerous/unsupported schemes (`file:`, `javascript:`, `vbscript:`, `data:`, `smb:`, `ftp:`, etc.),
 *   malformed URLs, and internal virtual Electron hosts.
 * - When `allowedHosts` is explicitly supplied, restricts the hostname to that list.
 */
export function isAllowedExternalUrl(
  rawUrl: string,
  allowedHosts?: readonly string[],
): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || INTERNAL_VIRTUAL_HOSTS.has(host)) return false;
  if (allowedHosts !== undefined) {
    return allowedHosts.some((entry) => entry.trim().toLowerCase() === host);
  }
  return true;
}

export function isAllowedPermissionRequest(params: {
  requestingUrl: string;
  permission: string;
  activeOrigin: string | null;
  trustedOrigins: ReadonlySet<string>;
  currentPageOrigin: string | null;
}): boolean {
  if (!ALLOWED_WEB_PERMISSIONS.has(params.permission)) return false;
  if (!params.activeOrigin || !params.currentPageOrigin) return false;
  if (params.currentPageOrigin !== params.activeOrigin) return false;
  if (!params.trustedOrigins.has(params.activeOrigin)) return false;
  const req = parseHttpOrigin(params.requestingUrl);
  if (!req) return false;
  return req.origin === params.activeOrigin;
}

export interface PreventableEventLike {
  preventDefault(): void;
}

export interface DownloadItemLike {
  getFilename(): string;
  pause?(): void;
  isPaused?(): boolean;
  resume?(): void;
  cancel(): void;
  setSavePath(savePath: string): void;
}

export interface PermissionRequestDetailsLike {
  requestingUrl?: string;
}

export interface ChildWindowLike {
  webContents: SecurityWebContentsLike;
}

export interface SecurityWebContentsLike {
  getURL(): string;
  on(event: 'will-navigate', listener: (event: PreventableEventLike, url: string) => void): unknown;
  on(event: 'will-redirect', listener: (event: PreventableEventLike, url: string) => void): unknown;
  on(event: 'will-attach-webview', listener: (event: PreventableEventLike) => void): unknown;
  on(event: 'did-create-window', listener: (window: ChildWindowLike, details?: unknown) => void): unknown;
  once?(event: 'destroyed', listener: () => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => WindowOpenHandlerResult): void;
}

export interface DisplayMediaSourceLike {
  id: string;
  name: string;
  display_id?: string;
}

export interface DisplayMediaRequestFrameLike {
  url?: string;
  origin?: string;
  top?: unknown;
}

export interface DisplayMediaRequestDetailsLike {
  frame?: DisplayMediaRequestFrameLike | null;
  securityOrigin?: string;
  userGesture?: boolean;
  videoRequested?: boolean;
  audioRequested?: boolean;
}

export interface DisplayMediaCallbackStreams {
  video?: DisplayMediaSourceLike;
  audio?: 'loopback' | 'loopbackWithMute';
}

export interface SecuritySessionLike {
  setPermissionRequestHandler(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (granted: boolean) => void,
      details?: PermissionRequestDetailsLike,
    ) => void,
  ): void;
  setPermissionCheckHandler?(
    handler: (
      webContents: unknown,
      permission: string,
      requestingOrigin: string,
    ) => boolean,
  ): void;
  setDisplayMediaRequestHandler?(
    handler: (
      request: DisplayMediaRequestDetailsLike,
      callback: (streams: DisplayMediaCallbackStreams) => void,
    ) => void,
  ): void;
  on(event: 'will-download', listener: (event: PreventableEventLike, item: DownloadItemLike, webContents: unknown) => void): unknown;
}

export interface ChildWindowSecurityGuardOptions {
  webContents: SecurityWebContentsLike;
  getActiveOrigin: () => string | null;
  getTrustedOrigins: () => ReadonlySet<string>;
  openExternal: (url: string) => Promise<void> | void;
  preloadPath?: string;
  externalDocsHosts?: readonly string[];
  onChildWindowCreated?: (childWindow: ChildWindowLike) => void;
  isAllowedSubframeUrl?: (url: string) => boolean;
}

export interface WindowSecurityGuardOptions {
  webContents: SecurityWebContentsLike;
  session: SecuritySessionLike;
  getActiveOrigin: () => string | null;
  getTrustedOrigins: () => ReadonlySet<string>;
  getCurrentTrustedOrigin: () => string | null;
  openExternal: (url: string) => Promise<void> | void;
  /**
   * Synchronously prompt user for a save path (e.g. `dialog.showSaveDialogSync`).
   * Electron's `DownloadItem.setSavePath()` is only honored synchronously within `will-download`.
   */
  promptSavePathSync: (suggestedFilename: string) => string | undefined | null;
  onTrustedMediaPermissionRequest?: (details?: PermissionRequestDetailsLike) => Promise<boolean> | boolean;
  /** Returns screen sources (e.g. `desktopCapturer.getSources({ types: ['screen'] })`) for trusted `getDisplayMedia()` calls. */
  getDisplayMediaSources?: () => Promise<DisplayMediaSourceLike[]> | DisplayMediaSourceLike[];
  /** Returns the primary display ID string (e.g. `String(screen.getPrimaryDisplay().id)`) for multi-monitor selection. */
  getPrimaryDisplayId?: () => string | null;
  onWebContentsAdded?: (webContents: unknown) => void;
  onWebContentsRemoved?: (webContents: unknown) => void;
  onWebContentsNavigatedAway?: (webContents: unknown) => void;
  preloadPath?: string;
  externalDocsHosts?: readonly string[];
  isAllowedSubframeUrl?: (url: string) => boolean;
}

/**
 * Attach §4.7 navigation, redirect, webview, and window-open guards onto a window's webContents
 * (and recursively onto any same-origin child BrowserWindows created via `did-create-window`).
 */
export function attachChildWindowSecurityGuards(options: ChildWindowSecurityGuardOptions): void {
  const {
    webContents,
    getActiveOrigin,
    getTrustedOrigins,
    openExternal,
    preloadPath,
    externalDocsHosts,
    onChildWindowCreated,
    isAllowedSubframeUrl,
  } = options;

  const enforceNavigation = (event: PreventableEventLike, targetUrl: string, _isInPlace?: unknown, isMainFrame?: unknown) => {
    const mainFrame = (event as { isMainFrame?: unknown }).isMainFrame;
    const isTopFrame = typeof mainFrame === 'boolean'
      ? mainFrame
      : typeof isMainFrame === 'boolean'
        ? isMainFrame
        : true;
    if (!isTopFrame && isAllowedSubframeUrl?.(targetUrl)) {
      return;
    }
    if (!isSameActiveOrigin(targetUrl, getActiveOrigin(), getTrustedOrigins())) {
      event.preventDefault();
    }
  };

  webContents.on('will-navigate', enforceNavigation);
  webContents.on('will-redirect', enforceNavigation);
  webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  webContents.setWindowOpenHandler(({ url }) => {
    const activeOrigin = getActiveOrigin();
    const trustedOrigins = getTrustedOrigins();
    if (isSameOriginDownloadUrl(url, activeOrigin, trustedOrigins)) {
      if (isAllowedExternalUrl(url, externalDocsHosts)) {
        void Promise.resolve(openExternal(url)).catch(() => {});
      }
      return { action: 'deny' };
    }
    if (isSameActiveOrigin(url, activeOrigin, trustedOrigins)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: buildChildWindowOptions(preloadPath),
      };
    }
    if (isAllowedExternalUrl(url, externalDocsHosts)) {
      void Promise.resolve(openExternal(url)).catch(() => {});
    }
    return { action: 'deny' };
  });

  webContents.on?.('did-create-window', (childWindow) => {
    onChildWindowCreated?.(childWindow);
    attachChildWindowSecurityGuards({
      webContents: childWindow.webContents,
      getActiveOrigin,
      getTrustedOrigins,
      openExternal,
      preloadPath,
      externalDocsHosts,
      onChildWindowCreated,
      isAllowedSubframeUrl,
    });
  });
}

function isSecurityWebContents(value: unknown): value is SecurityWebContentsLike {
  return Boolean(value && typeof value === 'object' && typeof (value as SecurityWebContentsLike).getURL === 'function');
}

/**
 * Enforce §4.7 Electron security guards on the main BrowserWindow and session:
 * - Same-active-origin navigation & redirect allowlist
 * - Same-origin popout BrowserWindow allowlist with enforced webPreferences + external URL handoff
 * - Child BrowserWindow security inheritance via `did-create-window`
 * - Webview attachment prevention (defense-in-depth alongside webviewTag=false)
 * - Active-trusted-origin scoped permission gate (clipboard, media, fullscreen, keyboardLock & notifications only)
 * - User-confirmed download destination (never silent disk writes)
 */
export function attachWindowSecurityGuards(options: WindowSecurityGuardOptions): void {
  const {
    webContents,
    session,
    getActiveOrigin,
    getTrustedOrigins,
    getCurrentTrustedOrigin,
    openExternal,
    promptSavePathSync,
    onTrustedMediaPermissionRequest,
    getDisplayMediaSources,
    getPrimaryDisplayId,
    onWebContentsAdded,
    onWebContentsRemoved,
    onWebContentsNavigatedAway,
    preloadPath,
    externalDocsHosts,
    isAllowedSubframeUrl,
  } = options;

  const allowedWebContents = new Set<unknown>([webContents]);
  const attachLifecycleListeners = (wc: SecurityWebContentsLike) => {
    const dynamicWc = wc as SecurityWebContentsLike & {
      on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    };
    dynamicWc.on?.('did-navigate', () => {
      if (!isSameActiveOrigin(wc.getURL(), getActiveOrigin(), getTrustedOrigins())) {
        onWebContentsNavigatedAway?.(wc);
      }
    });
    wc.once?.('destroyed', () => {
      allowedWebContents.delete(wc);
      onWebContentsRemoved?.(wc);
    });
  };
  onWebContentsAdded?.(webContents);
  attachLifecycleListeners(webContents);

  attachChildWindowSecurityGuards({
    webContents,
    getActiveOrigin,
    getTrustedOrigins,
    openExternal,
    preloadPath,
    externalDocsHosts,
    isAllowedSubframeUrl,
    onChildWindowCreated: (childWindow) => {
      allowedWebContents.add(childWindow.webContents);
      onWebContentsAdded?.(childWindow.webContents);
      attachLifecycleListeners(childWindow.webContents);
    },
  });

  const resolveWindowPageOrigin = (wc: unknown): string | null => {
    const mainTrusted = getCurrentTrustedOrigin();
    if (!mainTrusted) return null;
    if (wc === webContents) return mainTrusted;
    if (!isSecurityWebContents(wc)) return null;
    return isSameActiveOrigin(wc.getURL(), getActiveOrigin(), getTrustedOrigins()) ? getActiveOrigin() : null;
  };

  const isAllowedDisplayCaptureOrigin = (requestingUrl: string, wc: unknown): boolean => {
    const activeOrigin = getActiveOrigin();
    const trustedOrigins = getTrustedOrigins();
    const currentTrusted = getCurrentTrustedOrigin();
    if (!currentTrusted || !activeOrigin || !requestingUrl) return false;
    if (!allowedWebContents.has(wc)) return false;
    if ((wc as { isDestroyed?: () => boolean } | null)?.isDestroyed?.()) return false;
    if (isSecurityWebContents(wc)) {
      const liveUrl = wc.getURL();
      if (!liveUrl || !isSameActiveOrigin(liveUrl, activeOrigin, trustedOrigins)) return false;
    }
    const pageOrigin = resolveWindowPageOrigin(wc);
    if (!pageOrigin) return false;
    return isSameActiveOrigin(requestingUrl, activeOrigin, trustedOrigins)
      && isSameActiveOrigin(pageOrigin, activeOrigin, trustedOrigins);
  };

  const isLiveAllowedMainFrame = (frame: DisplayMediaRequestFrameLike | null): boolean => {
    if (!frame) return false;
    const activeOrigin = getActiveOrigin();
    const trustedOrigins = getTrustedOrigins();
    if (!activeOrigin) return false;
    const topRef = frame.top ?? frame;
    for (const wc of allowedWebContents) {
      if ((wc as { isDestroyed?: () => boolean } | null)?.isDestroyed?.()) continue;
      const mf = (wc as { mainFrame?: unknown } | null)?.mainFrame;
      if (!mf || (mf !== topRef && mf !== frame)) continue;
      if (isSecurityWebContents(wc)) {
        const liveUrl = wc.getURL();
        if (!liveUrl || !isSameActiveOrigin(liveUrl, activeOrigin, trustedOrigins)) {
          return false;
        }
      }
      const pageOrigin = resolveWindowPageOrigin(wc);
      if (!pageOrigin || !isSameActiveOrigin(pageOrigin, activeOrigin, trustedOrigins)) {
        return false;
      }
      return true;
    }
    return false;
  };

  session.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (!allowedWebContents.has(wc)) {
      callback(false);
      return;
    }
    const requestingUrl = details?.requestingUrl || (isSecurityWebContents(wc) ? wc.getURL() : webContents.getURL());
    if (permission === 'display-capture' && getDisplayMediaSources) {
      callback(isAllowedDisplayCaptureOrigin(requestingUrl, wc));
      return;
    }
    const granted = isAllowedPermissionRequest({
      requestingUrl,
      permission,
      activeOrigin: getActiveOrigin(),
      trustedOrigins: getTrustedOrigins(),
      currentPageOrigin: resolveWindowPageOrigin(wc),
    });
    if (!granted) {
      callback(false);
      return;
    }
    if (permission === 'media' && onTrustedMediaPermissionRequest) {
      Promise.resolve(onTrustedMediaPermissionRequest(details)).then(
        (allowed) => callback(Boolean(allowed)),
        () => callback(false),
      );
      return;
    }
    callback(true);
  });

  session.setPermissionCheckHandler?.((wc, permission, requestingOrigin) => {
    if (!allowedWebContents.has(wc)) return false;
    const requestingUrl = requestingOrigin || (isSecurityWebContents(wc) ? wc.getURL() : webContents.getURL());
    if (permission === 'display-capture' && getDisplayMediaSources) {
      return isAllowedDisplayCaptureOrigin(requestingUrl, wc);
    }
    return isAllowedPermissionRequest({
      requestingUrl,
      permission,
      activeOrigin: getActiveOrigin(),
      trustedOrigins: getTrustedOrigins(),
      currentPageOrigin: resolveWindowPageOrigin(wc),
    });
  });

  if (getDisplayMediaSources && typeof session.setDisplayMediaRequestHandler === 'function') {
    session.setDisplayMediaRequestHandler((request, callback) => {
      let settled = false;
      const respond = (streams: DisplayMediaCallbackStreams) => {
        if (settled) return;
        settled = true;
        callback(streams);
      };
      const verifyRequest = (): boolean => {
        const activeOrigin = getActiveOrigin();
        const trustedOrigins = getTrustedOrigins();
        const currentTrusted = getCurrentTrustedOrigin();
        if (!currentTrusted || !activeOrigin || request?.videoRequested === false) {
          return false;
        }
        const frame = request?.frame ?? null;
        if (!isLiveAllowedMainFrame(frame)) {
          return false;
        }
        const frameUrl = typeof frame?.url === 'string' ? frame.url : '';
        const secOrigin = typeof request?.securityOrigin === 'string' ? request.securityOrigin : '';
        if (!frameUrl && !secOrigin) return false;
        if (frameUrl && !isSameActiveOrigin(frameUrl, activeOrigin, trustedOrigins)) return false;
        if (secOrigin && !isSameActiveOrigin(secOrigin, activeOrigin, trustedOrigins)) return false;
        return true;
      };
      if (!verifyRequest()) {
        respond({});
        return;
      }
      Promise.resolve(getDisplayMediaSources()).then(
        (sources) => {
          // Re-verify trust and live frame ownership after async source enumeration.
          if (!verifyRequest()) {
            respond({});
            return;
          }
          if (!Array.isArray(sources) || sources.length === 0) {
            respond({});
            return;
          }
          const primaryDisplayId = getPrimaryDisplayId?.() ?? null;
          const primary = (primaryDisplayId
            ? sources.find((s) => s.display_id !== undefined && String(s.display_id) === String(primaryDisplayId))
            : undefined) ?? sources[0];
          if (!primary || typeof primary.id !== 'string' || !primary.id) {
            respond({});
            return;
          }
          respond({ video: primary });
        },
        () => respond({}),
      );
    });
  }

  session.on('will-download', (event, item, wc) => {
    if (wc && !allowedWebContents.has(wc)) {
      event.preventDefault();
      item.cancel();
      return;
    }
    const rawName = item.getFilename() || 'download';
    const safeName = path.basename(rawName) || 'download';
    try {
      const chosenPath = promptSavePathSync(safeName);
      if (!chosenPath) {
        event.preventDefault();
        item.cancel();
        return;
      }
      item.setSavePath(chosenPath);
    } catch {
      event.preventDefault();
      item.cancel();
    }
  });
}
