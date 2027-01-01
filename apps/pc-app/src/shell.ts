import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  reconcileBundledDaemonOnStartup,
  type BundledDaemonSyncResult,
} from './bundled-daemon-sync.js';
import {
  BindCoordinator,
  COOKIE_CSRF,
  COOKIE_SESSION,
  sameOriginNamedCookie,
  type BindCoordinatorDeps,
  type CookiesChangeEventLike,
  type LaunchAgentIssue,
} from './bind.js';
import {
  PC_APP_LOCALE_COOKIE,
  PcAppLocaleStore,
  normalizePcAppLocale,
  parseLocaleCookieValue,
  tPcApp,
  type PcAppLocale,
} from './i18n.js';
import {
  buildAppMenuTemplate,
  createAltGraphStateTracker,
  matchPcAppMenuShortcut,
  type MatchPcAppMenuShortcutOptions,
  type MenuItemOptionsLike,
  type PcAppBeforeInputEventInput,
} from './menu.js';
import {
  createPcAppLocalAutomationController,
  type PcAppLocalAutomationController,
  type PcAppLocalAutomationControllerDeps,
} from './local-automation-ipc.js';
import {
  createPcAppScreenCaptureController,
  type ScreenCaptureController,
  type ScreenCaptureControllerDeps,
} from './screen-capture.js';
import { createPendingOpenLocalAutomationController } from './pending-open-local-automation.js';
import { createPcAppMicTestController } from './mic-test.js';
import {
  attachWindowSecurityGuards,
  isAllowedExternalUrl,
  isSameActiveOrigin,
  isTrustedTopLevelFrameEvent,
  MAIN_WINDOW_WEB_PREFERENCES,
  type DisplayMediaSourceLike,
  type SecuritySessionLike,
  type SecurityWebContentsLike,
} from './security.js';
import {
  buildWelcomeDataUrl,
  isDefaultServerOrigin,
  openAddServerPrompt,
  WELCOME_SUBMIT_ORIGIN,
  type PromptWindowFactory,
  type ServerPromptInput,
  type WelcomeDataUrlOptions,
} from './server-prompt.js';
import type { LocaleDefaultServerRule } from './build-config.js';
import { normalizeAddedHttpsServerOrigin, normalizeServerOrigin, ServerStore } from './servers.js';
import {
  formatRamGbLabel,
  PcAppHighAccuracyPromptStore,
  shouldOfferHighAccuracyAsrUpgrade,
  WIN32_GPU_MIN_VRAM_MB,
  type PcAppSpeechModelStatus,
} from './speech-models.js';
import { TrustedOriginController, type TrustedWindowLike } from './trust.js';
import {
  createPcAppWindowRecovery,
  RECOVERY_RELOAD_PATH,
  RECOVERY_SERVERS_PATH,
  type PcAppRecoveryTrigger,
  type RenderProcessGoneDetails,
} from './window-recovery.js';
import type { PcAppAutoUpdaterController } from './auto-updater.js';
import {
  createPcAppAuthController,
  type PcAppAuthController,
} from './auth-ipc.js';
import {
  createPcAppLocalNodeController,
  defaultPublicIdentityCandidatePaths,
  readLocalNodePublicIdentity,
  type PcAppLocalNodeController,
  type PcAppLocalNodeControllerDeps,
} from './local-node-ipc.js';
import {
  createPcAppClipboardController,
  type PcAppClipboardController,
} from './clipboard-ipc.js';
import {
  createPcAppDeepLinkController,
  type PcAppDeepLinkController,
  type PcAppDeepLinkSource,
} from './deep-link.js';
import {
  appendTrustedRelayOriginsToCsp,
  createPcAppRelayBridge,
  type PcAppFetchLike,
  type PcAppRelayBridge,
  type PcAppSafeStorageLike,
} from './relay-bridge.js';
import {
  PC_APP_TCP_TUNNEL_CHANNELS,
  appendLoopbackFrameSrcToCsp,
  createPcAppTcpTunnelController,
  type PcAppTcpTunnelController,
} from './tcp-tunnel-ipc.js';
import {
  createPcAppDownloadController,
  type PcAppDownloadController,
  type PcAppDownloadSaveDialogResult,
} from './download-ipc.js';
import {
  createPcAppVoiceController,
  PC_APP_VOICE_CHANNELS,
  type PcAppIpcFrameLike,
  type PcAppIpcInvokeEventLike,
  type PcAppIpcMainLike,
  type PcAppVoiceControllerDeps,
  type PcAppVoiceEvent,
} from './voice-ipc.js';
import {
  GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS,
  normalizeGlobalVoiceActiveTarget,
  normalizeGlobalVoiceEnginePreference,
  type GlobalVoiceActiveTarget,
  type GlobalVoiceDictationAck,
  type GlobalVoiceDictationCommand,
  type GlobalVoiceDictationEvent,
  type GlobalVoiceEnginePreference,
  type GlobalVoiceSendRequest,
  type GlobalVoiceSendResult,
} from './global-voice.js';
import {
  normalizePcAppActiveTasks,
  normalizePcAppTaskCounts,
  resolvePcAppDesktopStatusTarget,
  type PcAppDesktopStatusSnapshot,
} from './status-ticker-core.js';
import {
  DEFAULT_PC_APP_CSP,
  DEFAULT_PC_APP_PERMISSIONS_POLICY,
  createPcAppWebBundleController,
  type PcAppWebBundleController,
  type PcAppWebBundleControllerDeps,
} from './web-bundle.js';

const EMPTY_ALLOWLIST_MEDIA_DIRECTIVE_RE = /^(camera|microphone)\s*=\s*\(\s*\)$/i;

/**
 * Upgrade empty `camera=()` / `microphone=()` Permissions-Policy directives to `(self)`
 * so PC App works against older self-hosted servers that still send `microphone=()`.
 * Preserves `geolocation=()`, all other directives, and any non-empty allowlist verbatim.
 */
export function allowSelfMediaInPermissionsPolicy(rawHeader: string): string {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return rawHeader;
  return rawHeader
    .split(',')
    .map((segment) => {
      const trimmed = segment.trim();
      const match = EMPTY_ALLOWLIST_MEDIA_DIRECTIVE_RE.exec(trimmed);
      if (!match) return trimmed;
      return `${match[1]!.toLowerCase()}=(self)`;
    })
    .filter(Boolean)
    .join(', ');
}

export const DOCS_HELP_URL = 'https://docs.im.codes';

export const PC_APP_SHORTCUTS_CHANNELS = Object.freeze({
  setRecording: 'imcodes:pc-shortcuts:set-recording',
  setRemoteDesktopCapture: 'imcodes:pc-shortcuts:set-remote-desktop-capture',
} as const);

export const PC_APP_THEME_CHANNELS = Object.freeze({
  syncTheme: 'imcodes:pc-theme:sync',
} as const);

export type PcAppThemeMode = 'dark' | 'light' | 'system';
export type PcAppResolvedTheme = 'dark' | 'light';

export interface ShellWindowLike extends TrustedWindowLike {
  on(event: 'closed', listener: () => void): unknown;
  isMinimized?(): boolean;
  isFocused?(): boolean;
  restore?(): void;
  show?(): void;
  focus?(): void;
  setBackgroundColor?(color: string): void;
  webContents: TrustedWindowLike['webContents'] & SecurityWebContentsLike & {
    mainFrame?: PcAppIpcFrameLike | null;
    session: SecuritySessionLike & {
      cookies?: CookiesChangeEventLike;
      clearStorageData?(options?: { origin?: string }): Promise<void>;
      protocol?: {
        handle(
          scheme: string,
          handler: (request: Request) => Response | Promise<Response>,
        ): void;
      };
      fetch?(
        input: Request | string,
        init?: RequestInit & { bypassCustomProtocolHandlers?: boolean },
      ): Promise<Response>;
      webRequest?: {
        onHeadersReceived(
          listener: (
            details: {
              url: string;
              resourceType?: string;
              responseHeaders?: Record<string, string | string[]>;
            },
            callback: (response: { responseHeaders?: Record<string, string | string[]> }) => void,
          ) => void,
        ): void;
      };
    };
    on(event: 'did-navigate', listener: () => void): unknown;
    on(event: 'did-finish-load', listener: () => void): unknown;
    on(event: 'focus', listener: () => void): unknown;
    on(
      event: 'before-input-event',
      listener: (event: { preventDefault(): void }, input: PcAppBeforeInputEventInput) => void,
    ): unknown;
    reload(): void;
    reloadIgnoringCache(): void;
    isCrashed?(): boolean;
    invalidate?(): void;
    toggleDevTools(): void;
    setIgnoreMenuShortcuts?(ignore: boolean): void;
    executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
    send?(channel: string, ...args: unknown[]): void;
  };
}

export type ProtocolBypassRequestLike = Request & { initiatorOrigin?: string | null };

/**
 * Reconstructs a `ses.fetch(..., { bypassCustomProtocolHandlers: true })` request
 * preserving Chromium's verified `initiatorOrigin` as the `Origin` header.
 * Electron constructs `protocol.handle` `GlobalRequest` objects with `Origin` missing
 * and exposes the true page/frame origin on `request.initiatorOrigin` instead.
 */
export function buildProtocolBypassRequest(request: ProtocolBypassRequestLike): Request {
  if (request.headers.has('origin')) {
    return request;
  }
  const initiatorOrigin = request.initiatorOrigin;
  if (typeof initiatorOrigin !== 'string' || initiatorOrigin.length === 0) {
    return request;
  }

  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return request;
  }

  let targetOrigin = '';
  try {
    targetOrigin = new URL(request.url).origin;
  } catch {
    // Malformed URL falls through to method check only.
  }

  const isNonSafeMethod = method !== 'OPTIONS';
  const isCrossOriginPreflight = method === 'OPTIONS'
    && targetOrigin.length > 0
    && initiatorOrigin !== targetOrigin;

  if (!isNonSafeMethod && !isCrossOriginPreflight) {
    return request;
  }

  const headers = new Headers(request.headers);
  headers.set('origin', initiatorOrigin);

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    credentials: request.credentials,
    redirect: request.redirect,
  };
  if (request.mode !== 'navigate' && request.mode !== 'no-cors') {
    init.mode = request.mode;
  }
  if (request.body !== null && method !== 'GET' && method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  return new Request(request.url, init);
}

export interface PcAppShellDeps {
  platform: NodeJS.Platform;
  appName: string;
  userDataDir: string;
  preloadPath?: string;
  ipcMain?: PcAppIpcMainLike;
  autoUpdater?: PcAppAutoUpdaterController | null;
  writeClipboardText?: (text: string) => Promise<void> | void;
  readClipboardText?: () => Promise<string> | string;
  safeStorage?: PcAppSafeStorageLike | null;
  relayFetch?: PcAppFetchLike;
  voiceDeps?: Partial<
    Pick<
      PcAppVoiceControllerDeps,
      | 'resourcesPath'
      | 'speechHelperPath'
      | 'winSpeechHelperPath'
      | 'linuxSpeechHelperPath'
      | 'mlxHelperPath'
      | 'winProvider'
      | 'linuxProvider'
      | 'speechModelsDir'
      | 'arch'
      | 'getMediaAccessStatus'
      | 'askForMediaAccess'
      | 'openSystemUrl'
      | 'runHelperSync'
      | 'runHelperAsync'
      | 'spawnHelper'
      | 'buildDevHelper'
      | 'isMlxSupported'
      | 'fetchModel'
      | 'mirrorOrigins'
      | 'customMirrors'
      | 'manifests'
      | 'locale'
      | 'timeZone'
      | 'onSpeechModelStatusChanged'
      | 'onInputDevicesChanged'
      | 'onVoiceEvent'
      | 'useResidentMlxWorker'
    >
  >;
  createMainWindow: (options: {
    width: number;
    height: number;
    minWidth: number;
    minHeight: number;
    title: string;
    webPreferences: typeof MAIN_WINDOW_WEB_PREFERENCES & { preload?: string; backgroundThrottling?: boolean };
  }) => ShellWindowLike;
  createPromptWindow: PromptWindowFactory;
  setApplicationMenu: (template: MenuItemOptionsLike[]) => void;
  openExternal: (url: string) => Promise<void> | void;
  showSaveDialogSync: (win: ShellWindowLike, defaultPath: string) => string | undefined;
  showSaveDialog?: (sender: unknown, options: { defaultPath: string }) => Promise<PcAppDownloadSaveDialogResult>;
  showItemInFolder?: (filePath: string) => Promise<void> | void;
  getDefaultDownloadsDir?: () => string;
  showMessageBox: (win: ShellWindowLike, options: {
    type: 'info' | 'question' | 'warning' | 'error';
    title: string;
    message: string;
    detail?: string;
    buttons: string[];
    defaultId?: number;
    cancelId?: number;
  }) => Promise<{ response: number }>;
  showNotification?: (options: { title: string; body: string }) => void;
  focusApp?: () => void;
  promptAddServer?: () => Promise<ServerPromptInput | null>;
  detectLocalBoundOrigin?: () => string | { origin: string; label?: string } | null;
  welcomeLocale?: string;
  localeDefaultServers?: readonly LocaleDefaultServerRule[];
  onLocaleChanged?: (locale: PcAppLocale) => void;
  onOpenSettings?: () => void;
  onCheckForUpdates?: () => void;
  getGlobalVoiceEnabled?: () => boolean;
  onToggleGlobalVoice?: (enabled: boolean) => void;
  onGlobalVoiceActiveTarget?: (target: GlobalVoiceActiveTarget | null) => void;
  onGlobalVoiceKeyInput?: (
    input: PcAppBeforeInputEventInput,
    options?: MatchPcAppMenuShortcutOptions,
  ) => boolean;
  getStatusTickerEnabled?: () => boolean;
  onToggleStatusTicker?: (enabled: boolean) => void;
  onDesktopStatusSnapshot?: (snapshot: PcAppDesktopStatusSnapshot) => void;
  onMainWindowDidFinishLoad?: () => void;
  onMainWindowClosed?: () => void;
  onSyncTheme?: (mode: PcAppThemeMode, resolved: PcAppResolvedTheme, mainWindow: ShellWindowLike | null) => void;
  onBindFallback?: (trustedOrigin: string | null) => Promise<void> | void;
  bindDeps?: Partial<
    Omit<
      BindCoordinatorDeps,
      | 'platform'
      | 'getCurrentTrustedOrigin'
      | 'onDidNavigateTrustedOrigin'
      | 'showMessageBox'
      | 'showNotification'
      | 'onStateChanged'
    >
  >;
  localNodeDeps?: Partial<
    Pick<
      PcAppLocalNodeControllerDeps,
      'arch' | 'env' | 'tempRoot' | 'identityPaths' | 'fetchImpl' | 'runCommand' | 'isRoot' | 'pollAttempts' | 'pollIntervalMs'
    >
  >;
  localAutomationDeps?: Partial<
    Pick<
      PcAppLocalAutomationControllerDeps,
      'resourcesPath' | 'helperBinaryPath' | 'ocrBinaryPath' | 'edgeBinaryPath' | 'localPanelBaseUrl' | 'fetchImpl' | 'spawnImpl' | 'runElevatedGrant' | 'isRoot' | 'autoStart'
    >
  >;
  screenCaptureDeps?: Partial<ScreenCaptureControllerDeps>;
  getDisplayMediaSources?: () => Promise<DisplayMediaSourceLike[]> | DisplayMediaSourceLike[];
  getPrimaryDisplayId?: () => string | null;
  webBundleDeps?: Partial<Pick<PcAppWebBundleControllerDeps, 'fetchImpl' | 'cooldownMs' | 'now'>>;
  externalDocsHosts?: readonly string[];
  getTotalMemoryBytes?: () => number;
}

export interface PcAppShellInstance {
  store: ServerStore;
  controller: TrustedOriginController;
  bind: BindCoordinator;
  voice: ReturnType<typeof createPcAppVoiceController>;
  downloads: PcAppDownloadController;
  clipboard: PcAppClipboardController;
  deepLink: PcAppDeepLinkController;
  auth: PcAppAuthController;
  tcpTunnel: PcAppTcpTunnelController;
  localNode: PcAppLocalNodeController;
  localAutomation: PcAppLocalAutomationController;
  screenCapture: ScreenCaptureController;
  relayBridge: PcAppRelayBridge;
  webBundle: PcAppWebBundleController;
  getLocale: () => PcAppLocale;
  getWindow: () => ShellWindowLike | null;
  getMainWindow: () => ShellWindowLike | null;
  sendGlobalVoiceToActive: (request: GlobalVoiceSendRequest) => Promise<GlobalVoiceSendResult>;
  globalDictationBridge: {
    getPreferredEngine: () => GlobalVoiceEnginePreference;
    start: (opts: {
      sessionId: string;
      locale?: string;
      onEvent: (ev: PcAppVoiceEvent) => void;
    }) => Promise<{ ok: boolean; error?: string; fallbackLocal?: boolean }>;
    stop: (opts: { sessionId: string; abort?: boolean }) => Promise<void>;
  };
  ensureWindow: () => Promise<ShellWindowLike>;
  focusWindow: () => Promise<ShellWindowLike | null>;
  openLocalAutomation: () => void;
  handleExternalDeepLink: (rawUrl: string, source?: PcAppDeepLinkSource) => Promise<boolean>;
  handleExternalArgv: (argv: readonly string[], source?: PcAppDeepLinkSource) => Promise<boolean>;
  showServerPicker: () => Promise<void>;
  addAndSelectServer: (rawUrl: string, label?: string) => Promise<string>;
  selectServer: (origin: string) => Promise<string>;
  removeServer: (origin: string) => Promise<boolean>;
  rebuildMenu: () => void;
  checkLaunchAgent: () => Promise<LaunchAgentIssue>;
  reconcileBundledDaemon: () => Promise<BundledDaemonSyncResult>;
  recoverMainWindowIfNeeded: (trigger: PcAppRecoveryTrigger, reason?: string) => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Create and manage the Electron PC App V1 window, server list switcher,
 * §4.7 security guards, and Phase B extension seams.
 */
export function createPcAppShell(deps: PcAppShellDeps): PcAppShellInstance {
  const store = new ServerStore(deps.userDataDir);
  const localeStore = new PcAppLocaleStore(deps.userDataDir);
  const highAccuracyPromptStore = new PcAppHighAccuracyPromptStore(deps.userDataDir);
  let lastPersistedLocale: PcAppLocale | null = localeStore.load();
  let activeLocale: PcAppLocale =
    lastPersistedLocale ?? normalizePcAppLocale(deps.welcomeLocale ?? Intl.DateTimeFormat().resolvedOptions().locale);
  let mainWindow: ShellWindowLike | null = null;
  const controller = new TrustedOriginController(store, () => mainWindow);
  let localNodeControllerRef: PcAppLocalNodeController | null = null;
  let screenCaptureControllerRef: ScreenCaptureController | null = null;
  let deepLinkControllerRef: PcAppDeepLinkController | null = null;
  let relayBridgeRef: PcAppRelayBridge | null = null;
  let activePrimaryAccountUserId: string | null = null;
  let captureRendererEpoch = 0;
  let bypassLocalBundleOnce = false;
  let activeTheme: PcAppResolvedTheme = 'dark';
  let voiceRef: ReturnType<typeof createPcAppVoiceController> | null = null;
  const windowRecovery = createPcAppWindowRecovery({
    getWindow: () => mainWindow,
    getActiveOrigin: () => controller.getActiveOrigin(),
    currentTrustedOrigin: () => controller.currentTrustedOrigin(),
    getLocale: () => activeLocale,
    getTheme: () => activeTheme,
    loadWelcomeScreen: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        return loadWelcomeScreen(mainWindow, undefined, { preserveRecoveryBudget: true });
      }
      return undefined;
    },
    setBypassLocalBundleOnce: (bypass) => {
      bypassLocalBundleOnce = bypass;
    },
    log: (message) => {
      if (voiceRef) {
        voiceRef.appendLog(message);
      } else {
        console.warn(message);
      }
    },
  });

  const handleGlobalVoiceBeforeInput = (
    event: { preventDefault?: () => void } | null | undefined,
    input: PcAppBeforeInputEventInput,
    options?: MatchPcAppMenuShortcutOptions,
  ): boolean => {
    if (!deps.onGlobalVoiceKeyInput?.(input, options)) return false;
    event?.preventDefault?.();
    return true;
  };

  const attachGlobalVoiceBeforeInputListener = (
    wc: { on?: (event: string, listener: (...args: unknown[]) => void) => unknown } | null | undefined,
  ): void => {
    if (!wc || typeof wc.on !== 'function') return;
    const altGraphTracker = createAltGraphStateTracker();
    wc.on('did-navigate', () => {
      altGraphTracker.reset();
    });
    wc.on('render-process-gone', () => {
      altGraphTracker.reset();
    });
    wc.on('focus', () => {
      altGraphTracker.reset();
    });
    wc.on('blur', () => {
      altGraphTracker.reset();
    });
    wc.on('before-input-event', (event: unknown, input: unknown) => {
      const typedInput = input as PcAppBeforeInputEventInput;
      if (altGraphTracker.handleInput(typedInput)) return;
      if (remoteDesktopCaptureWebContents.has(wc as TrustedShortcutWebContentsLike)) return;
      handleGlobalVoiceBeforeInput(
        event as { preventDefault?: () => void } | null | undefined,
        typedInput,
        { altGraphActive: altGraphTracker.isAltGraphActive() },
      );
    });
  };

  const createPromptWindowWithVoice: PromptWindowFactory = (opts) => {
    const modal = deps.createPromptWindow(opts);
    attachGlobalVoiceBeforeInputListener(
      modal.webContents as { on?: (event: string, listener: (...args: unknown[]) => void) => unknown },
    );
    return modal;
  };

  const bind = new BindCoordinator({
    keptBindingStorePath: path.join(deps.userDataDir, 'kept-bindings.json'),
    createPromptWindow: createPromptWindowWithVoice,
    writeClipboardText: deps.writeClipboardText,
    readControlledNodeIdentity: () => {
      const candidatePaths = deps.localNodeDeps?.identityPaths
        ?? defaultPublicIdentityCandidatePaths(deps.platform, deps.localNodeDeps?.env ?? deps.bindDeps?.env);
      return readLocalNodePublicIdentity(candidatePaths);
    },
    ...(deps.bindDeps ?? {}),
    platform: deps.platform,
    locale: activeLocale,
    getCurrentTrustedOrigin: () => controller.currentTrustedOrigin(),
    onDidNavigateTrustedOrigin: (listener) => controller.onDidNavigateTrustedOrigin(listener),
    showMessageBox: async (options) => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : await ensureWindow();
      return deps.showMessageBox(win, options);
    },
    showNotification: deps.showNotification ?? (() => {}),
    onStateChanged: (event) => {
      rebuildMenu();
      localNodeControllerRef?.notifyChanged(
        event?.reason === 'bind' ? { changeReason: 'bind' } : undefined,
      );
    },
  });

  const openExternalSafely = (url: string) => {
    if (isAllowedExternalUrl(url, deps.externalDocsHosts)) {
      return Promise.resolve(deps.openExternal(url)).catch(() => {});
    }
    return undefined;
  };

  const detectLocalBoundServer = (): { origin: string; label?: string } | null => {
    if (deps.detectLocalBoundOrigin) {
      try {
        const raw = deps.detectLocalBoundOrigin();
        if (!raw) return null;
        const originRaw = typeof raw === 'string' ? raw : raw.origin;
        const origin = normalizeServerOrigin(originRaw);
        const label = typeof raw === 'string' ? undefined : raw.label?.trim() || undefined;
        return { origin, ...(label ? { label } : {}) };
      } catch {
        return null;
      }
    }
    try {
      const summary = bind.getBoundSummary();
      if (!summary?.workerUrl) return null;
      const origin = normalizeServerOrigin(summary.workerUrl);
      const label = summary.serverName?.trim() || undefined;
      return { origin, ...(label ? { label } : {}) };
    } catch {
      return null;
    }
  };

  let shortcutRecordingActive = false;
  type TrustedShortcutWebContentsLike = SecurityWebContentsLike & {
    mainFrame?: PcAppIpcFrameLike | null;
    isDestroyed?(): boolean;
    setIgnoreMenuShortcuts?(ignore: boolean): void;
    on?(event: string, listener: (...args: unknown[]) => void): unknown;
  };
  const trustedWindowWebContents = new Set<TrustedShortcutWebContentsLike>();
  const remoteDesktopCaptureWebContents = new Set<TrustedShortcutWebContentsLike>();
  const captureListenersAttached = new WeakSet<TrustedShortcutWebContentsLike>();
  const syncMenuShortcutSuppression = (wc?: TrustedShortcutWebContentsLike | null) => {
    const target: TrustedShortcutWebContentsLike | null = wc
      ?? (mainWindow && !mainWindow.isDestroyed() ? (mainWindow.webContents as TrustedShortcutWebContentsLike) : null);
    if (!target) return;
    if (typeof target.isDestroyed === 'function' && target.isDestroyed()) return;
    const isMain = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === target);
    const ignored = (isMain && shortcutRecordingActive) || remoteDesktopCaptureWebContents.has(target);
    try {
      target.setIgnoreMenuShortcuts?.(ignored);
    } catch {
      // Ignore mock or disposed webContents without setIgnoreMenuShortcuts.
    }
  };
  const applyShortcutRecordingState = (active: boolean) => {
    shortcutRecordingActive = Boolean(active);
    syncMenuShortcutSuppression();
  };
  const applyRemoteDesktopCaptureState = (wc: TrustedShortcutWebContentsLike, active: boolean) => {
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) {
      remoteDesktopCaptureWebContents.delete(wc);
      return;
    }
    if (active) {
      remoteDesktopCaptureWebContents.add(wc);
    } else {
      remoteDesktopCaptureWebContents.delete(wc);
    }
    syncMenuShortcutSuppression(wc);
  };
  const resetMenuShortcutSuppression = () => {
    shortcutRecordingActive = false;
    const targets = new Set<TrustedShortcutWebContentsLike>(remoteDesktopCaptureWebContents);
    remoteDesktopCaptureWebContents.clear();
    if (mainWindow && !mainWindow.isDestroyed()) {
      targets.add(mainWindow.webContents);
    }
    for (const target of targets) {
      syncMenuShortcutSuppression(target);
    }
  };
  const resetWindowMenuShortcutSuppression = (wc: TrustedShortcutWebContentsLike) => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === wc) {
      shortcutRecordingActive = false;
    }
    remoteDesktopCaptureWebContents.delete(wc);
    syncMenuShortcutSuppression(wc);
  };
  const reconcileChildShortcutCapture = () => {
    const currentTrusted = controller.currentTrustedOrigin();
    const activeOrigin = controller.getActiveOrigin();
    const trustedOrigins = store.trustedOrigins();
    for (const wc of Array.from(trustedWindowWebContents)) {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === wc) {
        continue;
      }
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) {
        trustedWindowWebContents.delete(wc);
        remoteDesktopCaptureWebContents.delete(wc);
        continue;
      }
      const wcUrl = typeof wc.getURL === 'function' ? wc.getURL() : '';
      if (!currentTrusted || !activeOrigin || !wcUrl || !isSameActiveOrigin(wcUrl, activeOrigin, trustedOrigins)) {
        remoteDesktopCaptureWebContents.delete(wc);
        syncMenuShortcutSuppression(wc);
        trustedWindowWebContents.delete(wc);
      }
    }
  };

  const pendingOpenLocalAutomation = createPendingOpenLocalAutomationController(
    () => mainWindow,
    () => controller.currentTrustedOrigin(),
  );

  const selectTrustedServer = async (
    origin: string,
    options?: { bypassLocalBundleOnce?: boolean; preserveRecoveryEpoch?: boolean },
  ): Promise<string> => {
    bypassLocalBundleOnce = options?.bypassLocalBundleOnce === true;
    if (!options?.preserveRecoveryEpoch) {
      windowRecovery.onServerSelected(origin);
    }
    pendingOpenLocalAutomation.clear('server_selected');
    resetMenuShortcutSuppression();
    try {
      webBundle.promotePendingForOrigin(origin);
    } catch {
      // Never block server startup/selection on local bundle cache promotion errors.
    }
    localNodeControllerRef?.invalidateOriginContext();
    activePrimaryAccountUserId = null;
    captureRendererEpoch += 1;
    relayBridgeRef?.onActiveScopeChanged();
    screenCaptureControllerRef?.onActiveScopeChanged('server_selected');
    try {
      return await controller.selectServer(origin);
    } finally {
      localNodeControllerRef?.invalidateOriginContext();
    }
  };

  const loadWelcomeScreen = async (
    win: ShellWindowLike,
    extra?: Pick<WelcomeDataUrlOptions, 'initialUrl' | 'initialLabel' | 'errorMessage'>,
    options?: { preserveRecoveryBudget?: boolean },
  ) => {
    bypassLocalBundleOnce = false;
    if (!options?.preserveRecoveryBudget) {
      windowRecovery.onWelcomeScreenLoaded();
    }
    pendingOpenLocalAutomation.clear('welcome');
    resetMenuShortcutSuppression();
    localNodeControllerRef?.invalidateOriginContext();
    activePrimaryAccountUserId = null;
    captureRendererEpoch += 1;
    relayBridgeRef?.onActiveScopeChanged();
    screenCaptureControllerRef?.onActiveScopeChanged('welcome');
    controller.clearActiveOrigin();
    await win.loadURL(
      buildWelcomeDataUrl({
        servers: store.list(),
        detectedServer: detectLocalBoundServer(),
        locale: activeLocale,
        ...(deps.localeDefaultServers ? { localeDefaultServers: deps.localeDefaultServers } : {}),
        ...extra,
      }),
    );
  };

  const applyLocale = async (nextLocale: PcAppLocale, persist = true) => {
    if (persist && nextLocale !== lastPersistedLocale) {
      localeStore.save(nextLocale);
      lastPersistedLocale = nextLocale;
    }
    if (nextLocale === activeLocale) return;
    activeLocale = nextLocale;
    bind.setLocale(activeLocale);
    deps.onLocaleChanged?.(activeLocale);
    rebuildMenu();
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      controller.getActiveOrigin() === null &&
      mainWindow.webContents.getURL().startsWith('data:text/html')
    ) {
      await loadWelcomeScreen(mainWindow);
    }
  };

  const syncLocaleFromOriginCookies = async (origin: string) => {
    const win = mainWindow;
    const cookiesApi = win && !win.isDestroyed() ? win.webContents.session.cookies : undefined;
    if (!cookiesApi) return;
    try {
      const found = await cookiesApi.get({ url: origin, name: PC_APP_LOCALE_COOKIE });
      const matching = found.find(
        (c) =>
          c.name === PC_APP_LOCALE_COOKIE &&
          Boolean(c.value) &&
          (!c.domain || sameOriginNamedCookie(c, origin, PC_APP_LOCALE_COOKIE)),
      );
      if (!matching?.value) return;
      const parsed = parseLocaleCookieValue(matching.value);
      if (parsed) {
        await applyLocale(parsed, true);
      }
    } catch {
      // Ignore transient session cookie read failures.
    }
  };

  const loadWelcomeOrLastServer = async (win: ShellWindowLike) => {
    const pending = deepLinkControllerRef?.peekPending() ?? null;
    if (pending?.targetOrigin && store.trustedOrigins().has(pending.targetOrigin)) {
      const attemptNavSeq = controller.getNavSeq();
      try {
        await selectTrustedServer(pending.targetOrigin);
        return;
      } catch (err) {
        deepLinkControllerRef?.clearPendingIfSeq(pending.seq);
        if (controller.getNavSeq() !== attemptNavSeq + 1) {
          // A newer navigation superseded this startup attempt — never fall back over it.
          return;
        }
        voice.appendLog(`deep-link startup load failed origin=${pending.targetOrigin} reason=${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const lastOrigin = store.getLastOrigin();
    if (lastOrigin && store.trustedOrigins().has(lastOrigin)) {
      const attemptNavSeq = controller.getNavSeq();
      try {
        await selectTrustedServer(lastOrigin);
        return;
      } catch (err) {
        if (controller.getNavSeq() !== attemptNavSeq + 1) {
          return;
        }
        voice.appendLog(`startup server load failed origin=${lastOrigin} reason=${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await loadWelcomeScreen(win);
  };

  const showServerPicker = async () => {
    deepLinkControllerRef?.clearPending();
    const win = await ensureWindow();
    await loadWelcomeScreen(win);
    rebuildMenu();
  };

  const handleAddServer = async () => {
    const win = await ensureWindow();
    const promptFn =
      deps.promptAddServer ??
      (() => openAddServerPrompt(createPromptWindowWithVoice, { locale: activeLocale }));
    const input = await promptFn();
    if (!input) return;
    const saved = store.addServer(input.origin, input.label);
    await selectTrustedServer(saved.origin);
    rebuildMenu();
    void win;
  };

  const handleSelectServer = async (origin: string): Promise<string> => {
    deepLinkControllerRef?.clearPending();
    await ensureWindow();
    const selected = await selectTrustedServer(origin);
    rebuildMenu();
    return selected;
  };

  const handleRemoveServer = async (origin: string) => {
    const win = mainWindow;
    if (win && !win.isDestroyed()) {
      const { response } = await deps.showMessageBox(win, {
        type: 'question',
        title: tPcApp(activeLocale, 'dialog.removeServer.title'),
        message: tPcApp(activeLocale, 'dialog.removeServer.message', { origin }),
        buttons: [
          tPcApp(activeLocale, 'common.cancel'),
          tPcApp(activeLocale, 'common.remove'),
        ],
        defaultId: 1,
        cancelId: 0,
      });
      if (response !== 1) return;
    }

    const wasActive = controller.getActiveOrigin() === origin;
    const removed = store.removeServer(origin);
    if (!removed) return;
    relayBridgeRef?.removeCredentialsForOrigin(origin);

    if (wasActive && mainWindow && !mainWindow.isDestroyed()) {
      const next = store.getLastOrigin();
      if (next && store.trustedOrigins().has(next)) {
        await selectTrustedServer(next);
      } else {
        await loadWelcomeScreen(mainWindow);
      }
    }
    rebuildMenu();
  };

  const handleBindFallback = async () => {
    const origin = controller.currentTrustedOrigin();
    if (deps.onBindFallback) {
      await deps.onBindFallback(origin);
      return;
    }
    await bind.triggerManualBind();
  };

  const handleRebindLocalNode = async () => {
    const origin = controller.currentTrustedOrigin();
    const status = localNodeController.getStatus();
    if (!origin || !status.canInstallThisComputer || status.installing) {
      return;
    }
    if (status.boundToDifferentServer && mainWindow && !mainWindow.isDestroyed()) {
      const { response } = await deps.showMessageBox(mainWindow, {
        type: 'question',
        title: tPcApp(activeLocale, 'menu.server.localNodeRebindDialog.title'),
        message: tPcApp(activeLocale, 'menu.server.localNodeRebindDialog.message', {
          fromOrigin: status.identityServerOrigin ?? '',
          toOrigin: origin,
        }),
        buttons: [
          tPcApp(activeLocale, 'menu.server.localNodeRebindDialog.cancel'),
          tPcApp(activeLocale, 'menu.server.localNodeRebindDialog.confirm'),
        ],
        defaultId: 1,
        cancelId: 0,
      });
      if (response !== 1) {
        return;
      }
    }
    const res = await localNodeController.installThisComputer();
    rebuildMenu();
    if (!res.ok && mainWindow && !mainWindow.isDestroyed()) {
      const detailKey = res.errorCode === 'not_authenticated'
        ? 'menu.server.localNodeError.notAuthenticated'
        : res.errorCode === 'elevation_declined'
          ? 'menu.server.localNodeError.elevationDeclined'
          : res.errorCode === 'admin_required'
            ? 'menu.server.localNodeError.adminRequired'
            : 'menu.server.localNodeError.failed';
      await deps.showMessageBox(mainWindow, {
        type: 'warning',
        title: tPcApp(activeLocale, 'menu.server.localNodeError.title'),
        message: tPcApp(activeLocale, detailKey),
        buttons: [tPcApp(activeLocale, 'menu.server.localNodeError.ok')],
        defaultId: 0,
        cancelId: 0,
      });
    }
  };

  const handleClearSession = async () => {
    const origin = controller.currentTrustedOrigin();
    if (origin) {
      bind.clearAskedState(origin);
    }
    await controller.clearSession(origin ?? undefined);
    if (origin && mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(origin);
    }
  };

  const handleOpenSettings = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!controller.currentTrustedOrigin()) return;
    void mainWindow.webContents
      .executeJavaScript?.('window.dispatchEvent(new CustomEvent("imcodes:open-settings"))', true)
      ?.catch(() => {});
  };

  const handleOpenLocalAutomation = () => {
    pendingOpenLocalAutomation.request(mainWindow, controller.currentTrustedOrigin());
  };

  const reloadFromRecoveryTarget = (win: ShellWindowLike, options: { ignoreCache: boolean }) => {
    const targetUrl = windowRecovery.getRecoveryTargetUrl();
    const targetOrigin = windowRecovery.getRecoveryTargetOrigin();
    const attemptEpoch = windowRecovery.onExplicitNavigationOrReload();
    bypassLocalBundleOnce = options.ignoreCache;
    void (async () => {
      if (win.isDestroyed()) return;
      try {
        if (targetOrigin && store.trustedOrigins().has(targetOrigin)) {
          if (!options.ignoreCache) {
            try {
              webBundle.promotePendingForOrigin(targetOrigin);
            } catch {
              // Never block explicit reload on bundle cache errors.
            }
          }
          if (controller.getActiveOrigin() === targetOrigin) {
            await win.loadURL(targetUrl ?? targetOrigin);
          } else {
            await selectTrustedServer(targetOrigin, {
              bypassLocalBundleOnce: options.ignoreCache,
              preserveRecoveryEpoch: true,
            });
          }
        } else {
          await loadWelcomeOrLastServer(win);
        }
      } catch (err) {
        windowRecovery.onRecoveryReloadRejected({
          epoch: attemptEpoch,
          targetOrigin,
          targetUrl,
          error: err,
        });
      } finally {
        if (!win.isDestroyed()) {
          rebuildMenu();
        }
      }
    })();
  };

  const handleReload = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (windowRecovery.isRecoveryPageActive()) {
      reloadFromRecoveryTarget(mainWindow, { ignoreCache: false });
      return;
    }
    bypassLocalBundleOnce = false;
    windowRecovery.onExplicitNavigationOrReload();
    const origin = controller.currentTrustedOrigin();
    if (origin) {
      try {
        webBundle.promotePendingForOrigin(origin);
      } catch {
        // Never block explicit reload on bundle cache errors.
      }
    }
    mainWindow.webContents.reload();
  };

  const handleForceReload = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (windowRecovery.isRecoveryPageActive()) {
      reloadFromRecoveryTarget(mainWindow, { ignoreCache: true });
      return;
    }
    bypassLocalBundleOnce = true;
    windowRecovery.onExplicitNavigationOrReload();
    mainWindow.webContents.reloadIgnoringCache();
  };

  const handleToggleDevTools = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.toggleDevTools();
  };

  const rebuildMenu = () => {
    const template = buildAppMenuTemplate({
      platform: deps.platform,
      appName: deps.appName,
      locale: activeLocale,
      servers: store.list(),
      activeOrigin: controller.getActiveOrigin(),
      boundServer: bind.getBoundSummary(),
      speechModelStatus: voice?.getSpeechModelStatusSync(),
      onSelectSpeechModel: (model) => {
        void (async () => {
          let nextModel = model;
          if (deps.platform === 'win32' && model === 'qwen3-1.7b') {
            const st = voice.getSpeechModelStatusSync();
            const vramMb = st.vramMb;
            if (typeof vramMb === 'number' && vramMb < WIN32_GPU_MIN_VRAM_MB && mainWindow && !mainWindow.isDestroyed()) {
              const vramLabel = vramMb > 0 ? `${(vramMb / 1024).toFixed(1)} GB (${st.gpuName ?? 'GPU'})` : '0 GB (CPU)';
              const { response } = await deps.showMessageBox(mainWindow, {
                type: 'warning',
                title: tPcApp(activeLocale, 'menu.voice.lowVramDialog.title'),
                message: tPcApp(activeLocale, 'menu.voice.lowVramDialog.message', { vram: vramLabel }),
                buttons: [
                  tPcApp(activeLocale, 'menu.voice.lowVramDialog.cancel'),
                  tPcApp(activeLocale, 'menu.voice.lowVramDialog.confirm'),
                ],
                defaultId: 0,
                cancelId: 0,
              });
              if (response !== 1) {
                nextModel = 'qwen3-0.6b';
              }
            }
          }
          await voice.setSpeechModel(nextModel);
          rebuildMenu();
        })();
      },
      inputDevices: voice?.getInputDevicesSync(),
      selectedInputDevice: voice?.getSelectedInputDevice(),
      onSelectInputDevice: (uid) => {
        voice.setSelectedInputDevice(uid);
        rebuildMenu();
      },
      onRefreshInputDevices: () => {
        void voice.getInputDevices().then(() => rebuildMenu());
      },
      onOpenMicTest: () => {
        void micTest.open();
      },
      globalVoiceEnabled: deps.getGlobalVoiceEnabled?.(),
      onToggleGlobalVoice: deps.onToggleGlobalVoice,
      statusTickerEnabled: deps.getStatusTickerEnabled?.(),
      onToggleStatusTicker: deps.onToggleStatusTicker,
      onSelectServer: (origin) => void handleSelectServer(origin),
      onAddServer: () => void handleAddServer(),
      onSwitchServer: () => void showServerPicker(),
      onRemoveServer: (origin) => void handleRemoveServer(origin),
      onReload: handleReload,
      onForceReload: handleForceReload,
      onToggleDevTools: handleToggleDevTools,
      onClearSession: () => void handleClearSession(),
      onBindFallback: () => void handleBindFallback(),
      localNodeStatus: localNodeControllerRef?.getStatus() ?? null,
      onRebindLocalNode: () => void handleRebindLocalNode(),
      onOpenDocs: () => void openExternalSafely(DOCS_HELP_URL),
      onOpenSettings: deps.onOpenSettings ?? handleOpenSettings,
      onOpenLocalAutomation: handleOpenLocalAutomation,
      onStartScreenshot: () => void screenCaptureControllerRef?.startScreenshot(),
      onStartRecording: () => {
        if (screenCaptureControllerRef?.isRecordingActive()) {
          void screenCaptureControllerRef.stopRecording();
        } else {
          void screenCaptureControllerRef?.startRecording();
        }
      },
      onStopRecording: () => void screenCaptureControllerRef?.stopRecording(),
      onTogglePauseRecording: () => void screenCaptureControllerRef?.togglePauseRecording(),
      onAbortRecording: () => void screenCaptureControllerRef?.abortRecording(),
      recordingActive: screenCaptureControllerRef?.isRecordingActive() ?? false,
      recordingPaused: screenCaptureControllerRef?.isRecordingPaused() ?? false,
      onCheckForUpdates: deps.onCheckForUpdates,
      settingsEnabled: Boolean(controller.currentTrustedOrigin()),
    });
    deps.setApplicationMenu(template);
  };

  const voice = createPcAppVoiceController({
    platform: deps.platform,
    userDataDir: deps.userDataDir,
    resourcesPath: deps.voiceDeps?.resourcesPath ?? deps.bindDeps?.resourcesPath,
    isMainWebContents: (sender) => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === sender),
    getCurrentTrustedOrigin: () => controller.currentTrustedOrigin(),
    getActiveOrigin: () => controller.getActiveOrigin(),
    getTrustedOrigins: () => store.trustedOrigins(),
    getLocalBoundServerId: () => bind.getBoundServerIdForOrigin(controller.currentTrustedOrigin()),
    getSenderUrl: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : ''),
    sendToRenderer: (channel, payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send?.(channel, payload);
      }
    },
    onSpeechModelStatusChanged: () => rebuildMenu(),
    onInputDevicesChanged: () => rebuildMenu(),
    ...(deps.voiceDeps ?? {}),
  });
  const micTest = createPcAppMicTestController({
    getMainWindow: () => mainWindow,
    getCurrentTrustedOrigin: () => controller.currentTrustedOrigin(),
    getLocale: () => activeLocale,
    stopListening: (options) => voice.stopListening({ ...options, source: 'in-app' }),
  });
  voiceRef = voice;
  const allowedDownloadWebContents = new Set<unknown>();
  const downloads = createPcAppDownloadController({
    isAllowedWebContents: (sender) => {
      if (allowedDownloadWebContents.has(sender)) return true;
      return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === sender);
    },
    getCurrentTrustedOrigin: () => controller.currentTrustedOrigin(),
    getActiveOrigin: () => controller.getActiveOrigin(),
    getTrustedOrigins: () => store.trustedOrigins(),
    getSenderUrl: (sender) => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === sender) {
        return mainWindow.webContents.getURL();
      }
      return '';
    },
    getDefaultDownloadsDir: deps.getDefaultDownloadsDir,
    showSaveDialog: async (sender, options) => {
      if (deps.showSaveDialog) {
        return deps.showSaveDialog(sender, options);
      }
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { canceled: true };
      }
      const chosen = deps.showSaveDialogSync(mainWindow, options.defaultPath);
      return chosen ? { canceled: false, filePath: chosen } : { canceled: true };
    },
    showItemInFolder: async (filePath) => {
      await deps.showItemInFolder?.(filePath);
    },
  });
  const isTrustedMainWindowSender = (event: PcAppIpcInvokeEventLike): boolean => {
    const sender = event?.sender;
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents !== sender) return false;
    if (!controller.currentTrustedOrigin()) return false;
    const wcUrl = typeof mainWindow.webContents.getURL === 'function' ? mainWindow.webContents.getURL() : '';
    return isTrustedTopLevelFrameEvent({
      sender,
      senderFrame: event.senderFrame,
      activeOrigin: controller.getActiveOrigin(),
      trustedOrigins: store.trustedOrigins(),
      senderUrl: wcUrl,
    });
  };
  const isTrustedTopLevelWindowSender = (event: PcAppIpcInvokeEventLike): TrustedShortcutWebContentsLike | null => {
    const sender = event?.sender as TrustedShortcutWebContentsLike | undefined;
    if (!sender || typeof sender !== 'object') return null;
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return null;
    const isMain = Boolean(
      mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === sender,
    );
    if (!isMain && !trustedWindowWebContents.has(sender)) {
      return null;
    }
    if (!controller.currentTrustedOrigin()) return null;
    const activeOrigin = controller.getActiveOrigin();
    const trustedOrigins = store.trustedOrigins();
    if (!activeOrigin || !trustedOrigins.has(activeOrigin)) return null;
    const wcUrl = typeof sender.getURL === 'function' ? sender.getURL() : '';
    if (!wcUrl || !isSameActiveOrigin(wcUrl, activeOrigin, trustedOrigins)) return null;

    const senderFrame = event.senderFrame;
    if (!senderFrame || typeof senderFrame !== 'object') return null;
    if (senderFrame.detached === true) return null;
    if (typeof senderFrame.isDestroyed === 'function' && senderFrame.isDestroyed()) return null;
    const frameUrl = typeof senderFrame.url === 'string' ? senderFrame.url : '';
    if (!frameUrl || !isSameActiveOrigin(frameUrl, activeOrigin, trustedOrigins)) return null;
    if (senderFrame.parent != null) return null;
    if (senderFrame.top !== undefined && senderFrame.top !== senderFrame) return null;
    let mainFrame: PcAppIpcFrameLike | null | undefined;
    try {
      mainFrame = sender.mainFrame;
    } catch {
      return null;
    }
    if (!mainFrame || senderFrame !== mainFrame) return null;
    return sender;
  };
  const isTrustedMainWindowTopFrameSender = (event: PcAppIpcInvokeEventLike): boolean => {
    const sender = isTrustedTopLevelWindowSender(event);
    return Boolean(sender && mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents);
  };
  const clipboardController = createPcAppClipboardController({
    isTrustedSender: isTrustedMainWindowTopFrameSender,
    writeText: deps.writeClipboardText,
    readText: deps.readClipboardText,
  });
  let pendingCspReload = false;
  const relayBridge = createPcAppRelayBridge({
    userDataDir: deps.userDataDir,
    store,
    isTrustedSender: isTrustedMainWindowTopFrameSender,
    getActivePrimaryOrigin: () => controller.getActiveOrigin(),
    getActivePrimaryAccountUserId: () => activePrimaryAccountUserId,
    onActivePrimaryAccountChanged: (nextUserId) => {
      const prevUserId = activePrimaryAccountUserId;
      const isFirstPrimaryBind = prevUserId === null && nextUserId !== null;
      if (
        !isFirstPrimaryBind
        || hasConflictingPrimaryAccountUserId(lastRawGlobalVoiceTarget, controller.getActiveOrigin(), nextUserId)
      ) {
        activePrimaryAccountUserId = nextUserId;
        captureRendererEpoch += 1;
        clearGlobalVoiceTargetAndPending('account_changed');
        screenCaptureControllerRef?.onActiveScopeChanged('account_changed');
        return;
      }
      activePrimaryAccountUserId = nextUserId;
      if (lastRawGlobalVoiceTarget !== undefined) {
        applyGlobalVoiceActiveTarget(lastRawGlobalVoiceTarget);
      }
      screenCaptureControllerRef?.onPrimaryAccountBound?.(nextUserId);
    },
    safeStorage: deps.safeStorage,
    netFetch: deps.relayFetch,
    sessionFetch: async (_origin, url, init) => {
      const ses = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.session : null;
      if (!ses?.fetch) {
        throw new Error('session_fetch_unavailable');
      }
      return ses.fetch(url, { ...init, bypassCustomProtocolHandlers: true });
    },
    getSessionCsrfCookie: async (origin) => {
      const cookiesApi = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.session.cookies : undefined;
      if (!cookiesApi) return null;
      const csrfList = await cookiesApi.get({ url: origin, name: COOKIE_CSRF });
      const csrfCookie = csrfList.find((c) => c.name === COOKIE_CSRF && Boolean(c.value) && sameOriginNamedCookie(c, origin, COOKIE_CSRF));
      return csrfCookie?.value ?? null;
    },
    onTrustedOriginsChanged: (_origin, added) => {
      rebuildMenu();
      if (!added || pendingCspReload) return;
      if (!mainWindow || mainWindow.isDestroyed() || !controller.getActiveOrigin()) return;
      pendingCspReload = true;
      queueMicrotask(() => {
        pendingCspReload = false;
        if (mainWindow && !mainWindow.isDestroyed() && controller.getActiveOrigin()) {
          mainWindow.webContents.reload();
        }
      });
    },
  });
  const authController = createPcAppAuthController({
    isTrustedSender: (event, expectedOrigin) => {
      if (!isTrustedMainWindowTopFrameSender(event)) return false;
      if (expectedOrigin && controller.currentTrustedOrigin() !== expectedOrigin) return false;
      return true;
    },
    getCurrentTrustedOrigin: () => controller.currentTrustedOrigin(),
    openExternal: openExternalSafely,
    focusWindow: async () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized?.()) {
        mainWindow.restore?.();
      }
      mainWindow.show?.();
      mainWindow.focus?.();
      deps.focusApp?.();
    },
    getLocale: () => activeLocale,
  });
  const tcpTunnelController = createPcAppTcpTunnelController({
    isTrustedSender: isTrustedMainWindowTopFrameSender,
    getActiveOrigin: () => controller.getActiveOrigin(),
    getTrustedOrigins: () => store.trustedOrigins(),
    onTunnelClosed: (payload) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (!controller.currentTrustedOrigin()) return;
      try {
        mainWindow.webContents.send?.(PC_APP_TCP_TUNNEL_CHANNELS.closedEvent, payload);
      } catch {
        // ignore destroyed webContents
      }
    },
  });
  const cspHookedSessions = new WeakSet<object>();
  const protocolHookedSessions = new WeakSet<object>();
  const localNodeController = createPcAppLocalNodeController({
    platform: deps.platform,
    isTrustedSender: isTrustedMainWindowTopFrameSender,
    getCurrentTrustedOrigin: () => controller.currentTrustedOrigin(),
    getLocalBoundServerId: (origin) => bind.getBoundServerIdForOrigin(origin),
    getSessionCookies: async (origin) => {
      const cookiesApi = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.session.cookies : undefined;
      if (!cookiesApi) return { sessionValue: null, csrfValue: null };
      const [sessionList, csrfList] = await Promise.all([
        cookiesApi.get({ url: origin, name: 'rcc_session' }),
        cookiesApi.get({ url: origin, name: 'rcc_csrf' }),
      ]);
      const sessionCookie = sessionList.find((c) => c.name === 'rcc_session' && Boolean(c.value) && sameOriginNamedCookie(c, origin, 'rcc_session'));
      const csrfCookie = csrfList.find((c) => c.name === 'rcc_csrf' && Boolean(c.value) && sameOriginNamedCookie(c, origin, 'rcc_csrf'));
      return {
        sessionValue: sessionCookie?.value ?? null,
        csrfValue: csrfCookie?.value ?? null,
      };
    },
    sendToRenderer: (channel, payload) => {
      if (mainWindow && !mainWindow.isDestroyed() && controller.currentTrustedOrigin()) {
        mainWindow.webContents.send?.(channel, payload);
      }
    },
    onStatusChanged: () => {
      rebuildMenu();
    },
    ...(deps.localNodeDeps ?? {}),
  });
  localNodeControllerRef = localNodeController;
  const localAutomationController = createPcAppLocalAutomationController({
    platform: deps.platform,
    userDataDir: deps.userDataDir,
    isTrustedSender: isTrustedMainWindowTopFrameSender,
    safeStorage: deps.safeStorage ?? null,
    resourcesPath: deps.voiceDeps?.resourcesPath ?? deps.bindDeps?.resourcesPath ?? null,
    sendToRenderer: (channel, payload) => {
      if (mainWindow && !mainWindow.isDestroyed() && controller.currentTrustedOrigin()) {
        mainWindow.webContents.send?.(channel, payload);
      }
    },
    openExternalUrl: deps.openExternal,
    autoStart: true,
    ...(deps.localAutomationDeps ?? {}),
  });
  const screenCaptureController = createPcAppScreenCaptureController({
    platform: deps.platform,
    userDataDir: deps.userDataDir,
    isTrustedSender: isTrustedMainWindowTopFrameSender,
    resourcesPath: deps.voiceDeps?.resourcesPath ?? deps.bindDeps?.resourcesPath ?? null,
    getActiveScope: () => {
      const origin = controller.currentTrustedOrigin();
      if (!origin) return null;
      return {
        origin,
        accountUserId: activePrimaryAccountUserId,
        rendererEpoch: captureRendererEpoch,
      };
    },
    sendToRenderer: (channel, payload) => {
      if (mainWindow && !mainWindow.isDestroyed() && controller.currentTrustedOrigin()) {
        mainWindow.webContents.send?.(channel, payload);
      }
    },
    openExternalUrl: (url) => openExternalSafely(url),
    focusMainWindow: async () => { await focusWindow(); },
    onRecordingStateChanged: () => rebuildMenu(),
    ...(deps.screenCaptureDeps ?? {}),
  });
  screenCaptureControllerRef = screenCaptureController;
  const deepLinkController = createPcAppDeepLinkController({
    isTrustedSender: isTrustedMainWindowTopFrameSender,
    getTrustedOrigins: () => store.trustedOrigins(),
    getLastOrigin: () => store.getLastOrigin(),
    getFirstSavedOrigin: () => store.list()[0]?.origin ?? null,
    getCurrentTrustedOrigin: () => controller.currentTrustedOrigin(),
    getMainWindow: () => mainWindow,
    focusWindow: () => focusWindow(),
    selectTrustedServer,
    onError: (stage, error, origin) => {
      const msg = error instanceof Error ? error.message : String(error);
      voice.appendLog(`deep-link stage=${stage} origin=${origin ?? 'none'} error=${msg}`);
    },
  });
  deepLinkControllerRef = deepLinkController;
  relayBridgeRef = relayBridge;
  const webBundle = createPcAppWebBundleController({
    userDataDir: deps.userDataDir,
    getCurrentOrigin: () => controller.currentTrustedOrigin(),
    sendToRenderer: (channel, payload) => {
      if (mainWindow && !mainWindow.isDestroyed() && controller.currentTrustedOrigin()) {
        mainWindow.webContents.send?.(channel, payload);
      }
    },
    onApplyAndReload: (origin, options) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      let promoted = false;
      try {
        promoted = webBundle.promotePendingForOrigin(origin);
      } catch {
        promoted = false;
      }
      if (!promoted && options?.bypassActiveIfNoPending) {
        try {
          webBundle.invalidateActiveForOrigin(origin);
        } catch {
          // Ignore cache invalidation write failures; still bypass to live network.
        }
        bypassLocalBundleOnce = true;
        mainWindow.webContents.reloadIgnoringCache();
        return true;
      }
      bypassLocalBundleOnce = false;
      mainWindow.webContents.reload();
      return true;
    },
    ...(deps.webBundleDeps ?? {}),
  });
  const pendingGlobalVoiceSends = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; resolve: (result: GlobalVoiceSendResult) => void }
  >();
  const statusTickerSupported = deps.platform === 'darwin' || deps.platform === 'win32';
  const GLOBAL_DICTATION_START_ACK_TIMEOUT_MS = 2_000;
  const GLOBAL_DICTATION_STOP_ACK_TIMEOUT_MS = 8_000;
  const GLOBAL_DICTATION_ABORT_ACK_TIMEOUT_MS = 1_500;
  let preferredVoiceEngine: GlobalVoiceEnginePreference = { mode: 'local' };
  let lastRawGlobalVoiceTarget: unknown = undefined;
  const pendingGlobalDictationAcks = new Map<
    string,
    { action: 'start' | 'stop'; timer: ReturnType<typeof setTimeout>; resolve: (ack: GlobalVoiceDictationAck) => void }
  >();
  let activeGlobalDictation: {
    sessionId: string;
    onEvent: (ev: PcAppVoiceEvent) => void;
  } | null = null;

  const normalizeIncomingGlobalDictationEvent = (raw: unknown): PcAppVoiceEvent | null => {
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    switch (rec.type) {
      case 'loading':
        return {
          type: 'loading',
          ...(typeof rec.variant === 'string' && rec.variant.trim() ? { variant: rec.variant.trim() } : {}),
        };
      case 'ready':
        return { type: 'ready' };
      case 'start':
        return { type: 'start' };
      case 'level':
        return typeof rec.value === 'number' && Number.isFinite(rec.value)
          ? { type: 'level', value: rec.value }
          : null;
      case 'result':
        return typeof rec.text === 'string'
          ? { type: 'result', text: rec.text, isFinal: rec.isFinal === true }
          : null;
      case 'error':
        return typeof rec.code === 'string' && rec.code.trim()
          ? {
              type: 'error',
              code: rec.code.trim(),
              ...(typeof rec.message === 'string' ? { message: rec.message } : {}),
            }
          : null;
      case 'end':
        return { type: 'end' };
      default:
        return null;
    }
  };

  const pendingGlobalDictationKey = (sessionId: string, action: 'start' | 'stop') => `${sessionId}\0${action}`;

  const clearGlobalVoiceTargetAndPending = (error = 'window_unavailable') => {
    deps.onGlobalVoiceActiveTarget?.(null);
    if (statusTickerSupported) {
      deps.onDesktopStatusSnapshot?.({ target: null, activeTasks: [] });
    }
    preferredVoiceEngine = { mode: 'local' };
    lastRawGlobalVoiceTarget = undefined;
    for (const [key, entry] of pendingGlobalDictationAcks) {
      clearTimeout(entry.timer);
      entry.resolve({
        sessionId: key.split('\0')[0] ?? '',
        action: entry.action,
        ok: false,
        error,
        ...(entry.action === 'start' ? { fallbackLocal: true } : {}),
      });
      pendingGlobalDictationAcks.delete(key);
    }
    if (activeGlobalDictation) {
      const current = activeGlobalDictation;
      activeGlobalDictation = null;
      current.onEvent({ type: 'error', code: error, message: error });
    }
    for (const [reqId, entry] of pendingGlobalVoiceSends) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error });
      pendingGlobalVoiceSends.delete(reqId);
    }
  };

  const isNonPrimaryTargetOrigin = (rec: Record<string, unknown>, activeOrigin: string | null): boolean => {
    const rawRelay = typeof rec.relayOrigin === 'string' && rec.relayOrigin.trim()
      ? rec.relayOrigin.trim()
      : null;
    if (!rawRelay) return false;
    let normalizedRelay: string | null = null;
    try {
      normalizedRelay = normalizeServerOrigin(rawRelay);
    } catch {
      normalizedRelay = null;
    }
    return Boolean(!normalizedRelay || !activeOrigin || normalizedRelay !== activeOrigin);
  };

  const hasConflictingPrimaryAccountUserId = (
    value: unknown,
    activeOrigin: string | null,
    accountUserId: string,
  ): boolean => {
    if (!value || typeof value !== 'object') return false;
    const rec = value as Record<string, unknown>;
    if (
      !isNonPrimaryTargetOrigin(rec, activeOrigin)
      && typeof rec.accountUserId === 'string'
      && rec.accountUserId.trim()
      && rec.accountUserId.trim() !== accountUserId
    ) {
      return true;
    }
    if (rec.statusTarget && typeof rec.statusTarget === 'object') {
      return hasConflictingPrimaryAccountUserId(rec.statusTarget, activeOrigin, accountUserId);
    }
    return false;
  };

  const stampTargetScope = (value: unknown, activeOrigin: string | null): unknown => {
    if (!value || typeof value !== 'object') return value;
    const rec = value as Record<string, unknown>;
    const isNonPrimary = isNonPrimaryTargetOrigin(rec, activeOrigin);
    const stamped: Record<string, unknown> = {
      ...rec,
      ...(rec.relayOrigin == null && activeOrigin ? { relayOrigin: activeOrigin } : {}),
      ...(!isNonPrimary && rec.accountUserId == null && activePrimaryAccountUserId ? { accountUserId: activePrimaryAccountUserId } : {}),
    };
    if (rec.statusTarget && typeof rec.statusTarget === 'object') {
      stamped.statusTarget = stampTargetScope(rec.statusTarget, activeOrigin);
    }
    return stamped;
  };

  const applyGlobalVoiceActiveTarget = (rawTarget: unknown): void => {
    const scopedRawTarget = stampTargetScope(rawTarget, controller.getActiveOrigin());
    const normalizedTarget = normalizeGlobalVoiceActiveTarget(scopedRawTarget);
    deps.onGlobalVoiceActiveTarget?.(normalizedTarget);
    if (statusTickerSupported) {
      const activeTasks = normalizePcAppActiveTasks(scopedRawTarget);
      const taskCounts = normalizePcAppTaskCounts(scopedRawTarget, activeTasks);
      const statusTarget = resolvePcAppDesktopStatusTarget(scopedRawTarget, normalizedTarget);
      deps.onDesktopStatusSnapshot?.({ target: statusTarget, activeTasks, taskCounts });
    }
  };

  const globalDictationBridge = {
    getPreferredEngine: (): GlobalVoiceEnginePreference => preferredVoiceEngine,
    start: (opts: {
      sessionId: string;
      locale?: string;
      onEvent: (ev: PcAppVoiceEvent) => void;
    }): Promise<{ ok: boolean; error?: string; fallbackLocal?: boolean }> => {
      const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
      if (!sessionId) {
        return Promise.resolve({ ok: false, fallbackLocal: true, error: 'invalid_session' });
      }
      if (!mainWindow || mainWindow.isDestroyed() || !controller.currentTrustedOrigin()) {
        return Promise.resolve({ ok: false, fallbackLocal: true, error: 'renderer_unavailable' });
      }
      if (preferredVoiceEngine.mode !== 'remote') {
        return Promise.resolve({ ok: false, fallbackLocal: true, error: 'local_engine_selected' });
      }
      activeGlobalDictation = { sessionId, onEvent: opts.onEvent };
      const key = pendingGlobalDictationKey(sessionId, 'start');
      return new Promise((resolveOut) => {
        const timer = setTimeout(() => {
          pendingGlobalDictationAcks.delete(key);
          if (activeGlobalDictation?.sessionId === sessionId) {
            activeGlobalDictation = null;
          }
          try {
            const abortCmd: GlobalVoiceDictationCommand = { action: 'stop', sessionId, abort: true };
            mainWindow?.webContents.send?.(PC_APP_VOICE_CHANNELS.globalDictationCommand, abortCmd);
          } catch {
            // ignore disconnect race
          }
          resolveOut({ ok: false, fallbackLocal: true, error: 'renderer_timeout' });
        }, GLOBAL_DICTATION_START_ACK_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
        pendingGlobalDictationAcks.set(key, {
          action: 'start',
          timer,
          resolve: (ack) => {
            if (!ack.ok && ack.error !== 'drain_requested' && activeGlobalDictation?.sessionId === sessionId) {
              activeGlobalDictation = null;
            }
            resolveOut({
              ok: ack.ok,
              ...(ack.error ? { error: ack.error } : {}),
              ...(ack.fallbackLocal ? { fallbackLocal: true } : {}),
            });
          },
        });
        try {
          const cmd: GlobalVoiceDictationCommand = {
            action: 'start',
            sessionId,
            ...(opts.locale ? { locale: opts.locale } : {}),
          };
          mainWindow?.webContents.send?.(PC_APP_VOICE_CHANNELS.globalDictationCommand, cmd);
        } catch (err) {
          clearTimeout(timer);
          pendingGlobalDictationAcks.delete(key);
          if (activeGlobalDictation?.sessionId === sessionId) {
            activeGlobalDictation = null;
          }
          resolveOut({
            ok: false,
            fallbackLocal: true,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },
    stop: (opts: { sessionId: string; abort?: boolean }): Promise<void> => {
      const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
      if (!sessionId) return Promise.resolve();
      const startKey = pendingGlobalDictationKey(sessionId, 'start');
      const pendingStart = pendingGlobalDictationAcks.get(startKey);
      if (pendingStart) {
        clearTimeout(pendingStart.timer);
        pendingGlobalDictationAcks.delete(startKey);
        pendingStart.resolve({
          sessionId,
          action: 'start',
          ok: false,
          error: opts.abort ? 'aborted' : 'drain_requested',
        });
      }
      if (!mainWindow || mainWindow.isDestroyed() || !controller.currentTrustedOrigin()) {
        if (activeGlobalDictation?.sessionId === sessionId) {
          activeGlobalDictation = null;
        }
        return Promise.resolve();
      }
      const key = pendingGlobalDictationKey(sessionId, 'stop');
      const timeoutMs = opts.abort ? GLOBAL_DICTATION_ABORT_ACK_TIMEOUT_MS : GLOBAL_DICTATION_STOP_ACK_TIMEOUT_MS;
      return new Promise((resolveOut) => {
        const timer = setTimeout(() => {
          pendingGlobalDictationAcks.delete(key);
          if (activeGlobalDictation?.sessionId === sessionId) {
            activeGlobalDictation = null;
          }
          resolveOut();
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        pendingGlobalDictationAcks.set(key, {
          action: 'stop',
          timer,
          resolve: () => {
            if (activeGlobalDictation?.sessionId === sessionId) {
              activeGlobalDictation = null;
            }
            resolveOut();
          },
        });
        try {
          const cmd: GlobalVoiceDictationCommand = {
            action: 'stop',
            sessionId,
            ...(opts.abort ? { abort: true } : {}),
          };
          mainWindow?.webContents.send?.(PC_APP_VOICE_CHANNELS.globalDictationCommand, cmd);
        } catch {
          clearTimeout(timer);
          pendingGlobalDictationAcks.delete(key);
          if (activeGlobalDictation?.sessionId === sessionId) {
            activeGlobalDictation = null;
          }
          resolveOut();
        }
      });
    },
  };
  const sendGlobalVoiceToActive = (request: GlobalVoiceSendRequest): Promise<GlobalVoiceSendResult> => {
    if (!mainWindow || mainWindow.isDestroyed() || !controller.currentTrustedOrigin() || !request?.target) {
      return Promise.resolve({ ok: false, error: 'no_active_session' });
    }
    const requestId = typeof request.requestId === 'string' ? request.requestId.trim() : '';
    if (!requestId) {
      return Promise.resolve({ ok: false, error: 'invalid_request' });
    }
    return new Promise((resolveOut) => {
      const timer = setTimeout(() => {
        pendingGlobalVoiceSends.delete(requestId);
        resolveOut({ ok: false, error: 'send_timeout' });
      }, GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS + 1_000);
      if (typeof timer.unref === 'function') timer.unref();
      pendingGlobalVoiceSends.set(requestId, { timer, resolve: resolveOut });
      try {
        mainWindow?.webContents.send?.(PC_APP_VOICE_CHANNELS.sendToActive, request);
      } catch (err) {
        clearTimeout(timer);
        pendingGlobalVoiceSends.delete(requestId);
        resolveOut({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  };

  if (deps.ipcMain) {
    voice.registerIpc(deps.ipcMain);
    downloads.registerIpc(deps.ipcMain);
    deps.autoUpdater?.registerIpc(deps.ipcMain, isTrustedMainWindowSender);
    clipboardController.registerIpc(deps.ipcMain);
    deepLinkController.registerIpc(deps.ipcMain);
    authController.registerIpc(deps.ipcMain);
    tcpTunnelController.registerIpc(deps.ipcMain);
    localNodeController.registerIpc(deps.ipcMain);
    localAutomationController.registerIpc(deps.ipcMain);
    screenCaptureController.registerIpc(deps.ipcMain);
    relayBridge.registerIpc(deps.ipcMain);
    webBundle.registerIpc(deps.ipcMain, isTrustedMainWindowTopFrameSender);
    deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.setActiveTarget);
    deps.ipcMain.handle(
      PC_APP_VOICE_CHANNELS.setActiveTarget,
      async (event: PcAppIpcInvokeEventLike, rawTarget: unknown): Promise<boolean> => {
        if (!isTrustedMainWindowTopFrameSender(event)) {
          return false;
        }
        lastRawGlobalVoiceTarget = rawTarget;
        applyGlobalVoiceActiveTarget(rawTarget);
        return true;
      },
    );
    deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.ackSendToActive);
    deps.ipcMain.handle(
      PC_APP_VOICE_CHANNELS.ackSendToActive,
      async (event: PcAppIpcInvokeEventLike, rawAck: unknown): Promise<boolean> => {
        if (!isTrustedMainWindowTopFrameSender(event)) {
          return false;
        }
        if (!rawAck || typeof rawAck !== 'object') return false;
        const rec = rawAck as Record<string, unknown>;
        const requestId = typeof rec.requestId === 'string' ? rec.requestId.trim() : '';
        if (!requestId) return false;
        const pending = pendingGlobalVoiceSends.get(requestId);
        if (!pending) return false;
        clearTimeout(pending.timer);
        pendingGlobalVoiceSends.delete(requestId);
        pending.resolve({
          ok: rec.ok === true,
          ...(typeof rec.sessionLabel === 'string' && rec.sessionLabel.trim()
            ? { sessionLabel: rec.sessionLabel.trim() }
            : {}),
          ...(typeof rec.error === 'string' && rec.error.trim()
            ? { error: rec.error.trim() }
            : {}),
        });
        return true;
      },
    );
    deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.setEnginePreference);
    deps.ipcMain.handle(
      PC_APP_VOICE_CHANNELS.setEnginePreference,
      async (event: PcAppIpcInvokeEventLike, rawPref: unknown): Promise<boolean> => {
        if (!isTrustedMainWindowTopFrameSender(event)) {
          return false;
        }
        preferredVoiceEngine = normalizeGlobalVoiceEnginePreference(rawPref);
        return true;
      },
    );
    deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.ackGlobalDictation);
    deps.ipcMain.handle(
      PC_APP_VOICE_CHANNELS.ackGlobalDictation,
      async (event: PcAppIpcInvokeEventLike, rawAck: unknown): Promise<boolean> => {
        if (!isTrustedMainWindowTopFrameSender(event)) {
          return false;
        }
        if (!rawAck || typeof rawAck !== 'object') return false;
        const rec = rawAck as Record<string, unknown>;
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
        const action = rec.action === 'start' || rec.action === 'stop' ? rec.action : null;
        if (!sessionId || !action) return false;
        const key = pendingGlobalDictationKey(sessionId, action);
        const pending = pendingGlobalDictationAcks.get(key);
        if (!pending || pending.action !== action) return false;
        clearTimeout(pending.timer);
        pendingGlobalDictationAcks.delete(key);
        pending.resolve({
          sessionId,
          action,
          ok: rec.ok === true,
          ...(typeof rec.error === 'string' && rec.error.trim() ? { error: rec.error.trim() } : {}),
          ...(rec.fallbackLocal === true ? { fallbackLocal: true } : {}),
        });
        return true;
      },
    );
    deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.globalDictationEvent);
    deps.ipcMain.handle(
      PC_APP_VOICE_CHANNELS.globalDictationEvent,
      async (event: PcAppIpcInvokeEventLike, rawEnvelope: unknown): Promise<boolean> => {
        if (!isTrustedMainWindowTopFrameSender(event)) {
          return false;
        }
        if (!rawEnvelope || typeof rawEnvelope !== 'object') return false;
        const rec = rawEnvelope as Record<string, unknown>;
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
        if (!sessionId || !activeGlobalDictation || activeGlobalDictation.sessionId !== sessionId) {
          return false;
        }
        const normalizedEvent = normalizeIncomingGlobalDictationEvent(rec.event as GlobalVoiceDictationEvent);
        if (!normalizedEvent) return false;
        activeGlobalDictation.onEvent(normalizedEvent);
        return true;
      },
    );
    deps.ipcMain.removeHandler?.(PC_APP_SHORTCUTS_CHANNELS.setRecording);
    deps.ipcMain.handle(
      PC_APP_SHORTCUTS_CHANNELS.setRecording,
      async (event: PcAppIpcInvokeEventLike, recording: unknown): Promise<boolean> => {
        if (!isTrustedMainWindowTopFrameSender(event) || typeof recording !== 'boolean') {
          return false;
        }
        applyShortcutRecordingState(recording);
        return true;
      },
    );
    deps.ipcMain.removeHandler?.(PC_APP_SHORTCUTS_CHANNELS.setRemoteDesktopCapture);
    deps.ipcMain.handle(
      PC_APP_SHORTCUTS_CHANNELS.setRemoteDesktopCapture,
      async (event: PcAppIpcInvokeEventLike, active: unknown): Promise<boolean> => {
        const sender = isTrustedTopLevelWindowSender(event);
        if (!sender || typeof active !== 'boolean') {
          return false;
        }
        applyRemoteDesktopCaptureState(sender, active);
        return true;
      },
    );
    deps.ipcMain.removeHandler?.(PC_APP_THEME_CHANNELS.syncTheme);
    deps.ipcMain.handle(
      PC_APP_THEME_CHANNELS.syncTheme,
      async (event: PcAppIpcInvokeEventLike, payload: unknown): Promise<boolean> => {
        if (!isTrustedMainWindowTopFrameSender(event) || !payload || typeof payload !== 'object') {
          return false;
        }
        const record = payload as { mode?: unknown; resolved?: unknown };
        const mode: PcAppThemeMode | null =
          record.mode === 'dark' || record.mode === 'light' || record.mode === 'system'
            ? record.mode
            : null;
        const resolved: PcAppResolvedTheme | null =
          record.resolved === 'dark' || record.resolved === 'light'
            ? record.resolved
            : null;
        if (!mode || !resolved) return false;
        activeTheme = resolved;
        deps.onSyncTheme?.(mode, resolved, mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
        return true;
      },
    );
  }
  let initialSpeechModelStatusPromise: Promise<PcAppSpeechModelStatus> | null = null;
  if (deps.platform === 'darwin' || deps.platform === 'win32' || deps.platform === 'linux') {
    initialSpeechModelStatusPromise = voice.getSpeechModelStatus().then((status) => {
      if (deps.platform === 'darwin' || deps.platform === 'win32') {
        rebuildMenu();
      }
      return status;
    });
    void initialSpeechModelStatusPromise;
    if (deps.platform === 'darwin' || deps.platform === 'win32') {
      void voice.warmSelectedSpeechModel();
      void voice.getInputDevices();
    }
  }

  let highAccuracyPromptChecked = false;
  let highAccuracyPromptInFlight: Promise<void> | null = null;
  const maybePromptHighAccuracyAsrUpgrade = async (): Promise<void> => {
    if (disposePromise || highAccuracyPromptChecked) return;
    if (highAccuracyPromptInFlight) return highAccuracyPromptInFlight;
    if (deps.platform !== 'darwin' && deps.platform !== 'win32' && deps.platform !== 'linux') {
      highAccuracyPromptChecked = true;
      return;
    }
    if (highAccuracyPromptStore.load() !== null) {
      highAccuracyPromptChecked = true;
      return;
    }

    highAccuracyPromptInFlight = (async () => {
      try {
        const initPromise = initialSpeechModelStatusPromise ?? voice.getSpeechModelStatus();
        await initPromise.catch(() => {});
        if (disposePromise || !mainWindow || mainWindow.isDestroyed()) return;
        const status = voice.getSpeechModelStatusSync();
        const totalMemoryBytes = (deps.getTotalMemoryBytes ?? os.totalmem)();
        const decision = highAccuracyPromptStore.load();
        if (!shouldOfferHighAccuracyAsrUpgrade({
          platform: deps.platform,
          totalMemoryBytes,
          status,
          persistedDecision: decision,
        })) {
          highAccuracyPromptChecked = true;
          return;
        }
        highAccuracyPromptChecked = true;
        const { response } = await deps.showMessageBox(mainWindow, {
          type: 'info',
          title: tPcApp(activeLocale, 'menu.voice.highAccuracyPrompt.title'),
          message: tPcApp(activeLocale, 'menu.voice.highAccuracyPrompt.message', {
            ram: formatRamGbLabel(totalMemoryBytes),
          }),
          buttons: [
            tPcApp(activeLocale, 'menu.voice.highAccuracyPrompt.dismiss'),
            tPcApp(activeLocale, 'menu.voice.highAccuracyPrompt.confirm'),
          ],
          defaultId: 1,
          cancelId: 0,
        });
        if (disposePromise) return;
        if (response === 1) {
          highAccuracyPromptStore.save('accepted');
          await voice.setSpeechModel('qwen3-1.7b');
          rebuildMenu();
        } else {
          highAccuracyPromptStore.save('dismissed');
        }
      } catch {
        // Non-fatal: startup prompt must never crash or block window lifecycle.
        highAccuracyPromptChecked = true;
      } finally {
        highAccuracyPromptInFlight = null;
      }
    })();
    return highAccuracyPromptInFlight;
  };

  const ensureWindow = async (): Promise<ShellWindowLike> => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      return mainWindow;
    }

    const win = deps.createMainWindow({
      width: 1280,
      height: 820,
      minWidth: 800,
      minHeight: 560,
      title: deps.appName,
      webPreferences: deps.preloadPath
        ? { ...MAIN_WINDOW_WEB_PREFERENCES, backgroundThrottling: false, preload: deps.preloadPath }
        : { ...MAIN_WINDOW_WEB_PREFERENCES, backgroundThrottling: false },
    });
    mainWindow = win;
    // Capture the live WebContents reference before close/destroy because Electron's
    // BrowserWindow#webContents getter throws "Object has been destroyed" inside 'closed'.
    const mainWebContents = win.webContents;

    attachWindowSecurityGuards({
      webContents: mainWebContents,
      session: mainWebContents.session,
      getActiveOrigin: () => controller.getActiveOrigin(),
      getTrustedOrigins: () => controller.trustedOrigins(),
      getCurrentTrustedOrigin: () => controller.currentTrustedOrigin(),
      openExternal: openExternalSafely,
      promptSavePathSync: (suggestedFilename) => {
        if (!mainWindow || mainWindow.isDestroyed()) return null;
        return deps.showSaveDialogSync(mainWindow, suggestedFilename) ?? null;
      },
      onTrustedMediaPermissionRequest: () => voice.ensureMediaAccessOnWebPermissionRequest(),
      getDisplayMediaSources: deps.getDisplayMediaSources,
      getPrimaryDisplayId: deps.getPrimaryDisplayId,
      onWebContentsAdded: (wc) => {
        allowedDownloadWebContents.add(wc);
        const shortcutWc = wc as TrustedShortcutWebContentsLike;
        trustedWindowWebContents.add(shortcutWc);
        if (!captureListenersAttached.has(shortcutWc) && shortcutWc !== mainWebContents) {
          captureListenersAttached.add(shortcutWc);
          shortcutWc.on?.('did-navigate', () => {
            applyRemoteDesktopCaptureState(shortcutWc, false);
          });
          shortcutWc.on?.('render-process-gone', () => {
            applyRemoteDesktopCaptureState(shortcutWc, false);
          });
          attachGlobalVoiceBeforeInputListener(shortcutWc);
        }
      },
      onWebContentsRemoved: (wc) => {
        allowedDownloadWebContents.delete(wc);
        const shortcutWc = wc as TrustedShortcutWebContentsLike;
        trustedWindowWebContents.delete(shortcutWc);
        remoteDesktopCaptureWebContents.delete(shortcutWc);
        void downloads.cleanupWebContents(wc);
      },
      onWebContentsNavigatedAway: (wc) => {
        applyRemoteDesktopCaptureState(wc as TrustedShortcutWebContentsLike, false);
        void downloads.cleanupWebContents(wc);
      },
      preloadPath: deps.preloadPath,
      externalDocsHosts: deps.externalDocsHosts,
      isAllowedSubframeUrl: (targetUrl) => tcpTunnelController.isAllowedLoopbackUrl(targetUrl),
    });

    const ses = win.webContents.session;
    const sesProtocol = ses.protocol;
    const sesFetch = ses.fetch;
    if (
      sesProtocol
      && typeof sesProtocol.handle === 'function'
      && typeof sesFetch === 'function'
      && !protocolHookedSessions.has(ses)
    ) {
      protocolHookedSessions.add(ses);
      const handleProtocolRequest = async (request: Request): Promise<Response> => {
        const bypass = () =>
          sesFetch.call(ses, buildProtocolBypassRequest(request as ProtocolBypassRequestLike), {
            bypassCustomProtocolHandlers: true,
          });
        if (bypassLocalBundleOnce) {
          return bypass();
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return bypass();
        }
        let parsed: URL;
        try {
          parsed = new URL(request.url);
        } catch {
          return bypass();
        }
        const activeOrigin = controller.getActiveOrigin();
        const trustedOrigins = store.trustedOrigins();
        if (!activeOrigin || parsed.origin !== activeOrigin || !trustedOrigins.has(parsed.origin)) {
          return bypass();
        }
        const asset = webBundle.resolveBundleAsset(parsed.origin, parsed.pathname);
        if (!asset) {
          return bypass();
        }
        try {
          const data = await readFile(asset.filePath);
          const headers: Record<string, string> = {
            'Content-Type': asset.contentType,
            'Content-Length': String(data.byteLength),
          };
          if (asset.isHtml) {
            headers['Cache-Control'] = 'no-store';
            headers['X-Frame-Options'] = 'DENY';
            headers['X-Content-Type-Options'] = 'nosniff';
            headers['Referrer-Policy'] = 'no-referrer';
            headers['Permissions-Policy'] = DEFAULT_PC_APP_PERMISSIONS_POLICY;
            headers['Content-Security-Policy'] = appendTrustedRelayOriginsToCsp(
              appendLoopbackFrameSrcToCsp(asset.cspHeader ?? DEFAULT_PC_APP_CSP),
              store.trustedOrigins(),
            );
          } else if (asset.isImmutable) {
            headers['Cache-Control'] = 'public, max-age=31536000, immutable';
          } else {
            headers['Cache-Control'] = 'no-cache';
          }
          return new Response(request.method === 'HEAD' ? null : new Uint8Array(data), {
            status: 200,
            headers,
          });
        } catch {
          return bypass();
        }
      };
      sesProtocol.handle('https', handleProtocolRequest);
      sesProtocol.handle('http', handleProtocolRequest);
    }

    if (win.webContents.session.webRequest && !cspHookedSessions.has(win.webContents.session)) {
      cspHookedSessions.add(win.webContents.session);
      win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
        const headers = details.responseHeaders;
        const activeOrigin = controller.getActiveOrigin();
        const trustedOrigins = store.trustedOrigins();
        const isMainFrame = details.resourceType === undefined || details.resourceType === 'mainFrame';
        if (
          !headers
          || !isMainFrame
          || !isSameActiveOrigin(details.url, activeOrigin, trustedOrigins)
        ) {
          callback({});
          return;
        }
        const nextHeaders: Record<string, string | string[]> = { ...headers };
        let changed = false;
        for (const [key, val] of Object.entries(nextHeaders)) {
          const lowerKey = key.toLowerCase();
          if (lowerKey === 'content-security-policy') {
            if (typeof val === 'string') {
              nextHeaders[key] = appendTrustedRelayOriginsToCsp(
                appendLoopbackFrameSrcToCsp(val),
                trustedOrigins,
              );
              changed = true;
            } else if (Array.isArray(val) && val.length > 0) {
              nextHeaders[key] = val.map((entry) => appendTrustedRelayOriginsToCsp(
                appendLoopbackFrameSrcToCsp(entry),
                trustedOrigins,
              ));
              changed = true;
            }
          } else if (lowerKey === 'permissions-policy') {
            if (typeof val === 'string') {
              nextHeaders[key] = allowSelfMediaInPermissionsPolicy(val);
              changed = true;
            } else if (Array.isArray(val) && val.length > 0) {
              nextHeaders[key] = val.map((entry) => allowSelfMediaInPermissionsPolicy(entry));
              changed = true;
            }
          }
        }
        callback(changed ? { responseHeaders: nextHeaders } : {});
      });
    }

    win.webContents.on('will-navigate', (event, rawTarget) => {
      let parsed: URL;
      try {
        parsed = new URL(rawTarget);
      } catch {
        return;
      }
      if (parsed.origin !== WELCOME_SUBMIT_ORIGIN) {
        return;
      }
      event.preventDefault();
      const currentUrl = win.webContents.getURL();
      if (currentUrl.startsWith('data:text/html') && windowRecovery.isRecoveryPageActive()) {
        if (parsed.pathname === RECOVERY_RELOAD_PATH) {
          reloadFromRecoveryTarget(win, { ignoreCache: false });
          return;
        }
        if (parsed.pathname === RECOVERY_SERVERS_PATH) {
          windowRecovery.onExplicitNavigationOrReload();
          void showServerPicker();
          return;
        }
        return;
      }
      // Only honor welcome virtual navigation while on the sandboxed welcome data: page (no active remote origin).
      if (controller.getActiveOrigin() !== null || !currentUrl.startsWith('data:text/html')) {
        return;
      }

      if (parsed.pathname === '/connect') {
        const rawUrl = parsed.searchParams.get('url') ?? '';
        void (async () => {
          try {
            const origin = normalizeServerOrigin(rawUrl);
            if (!store.trustedOrigins().has(origin)) {
              const detected = detectLocalBoundServer();
              const label = detected?.origin === origin ? detected.label : undefined;
              store.addServer(origin, label);
            }
            await selectTrustedServer(origin);
            rebuildMenu();
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            await loadWelcomeScreen(win, { initialUrl: rawUrl, errorMessage });
          }
        })();
        return;
      }

      if (parsed.pathname === '/add') {
        const rawUrl = parsed.searchParams.get('url') ?? '';
        const rawLabel = parsed.searchParams.get('label') ?? '';
        const cleanLabel = rawLabel.trim() || undefined;
        void (async () => {
          try {
            const origin = normalizeAddedHttpsServerOrigin(rawUrl);
            store.addServer(origin, cleanLabel);
            await selectTrustedServer(origin);
            rebuildMenu();
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            await loadWelcomeScreen(win, {
              initialUrl: rawUrl,
              initialLabel: rawLabel,
              errorMessage,
            });
          }
        })();
        return;
      }

      if (parsed.pathname === '/remove') {
        const rawUrl = parsed.searchParams.get('url') ?? '';
        void (async () => {
          try {
            const origin = normalizeServerOrigin(rawUrl);
            if (!isDefaultServerOrigin(origin, activeLocale, deps.localeDefaultServers)) {
              if (store.removeServer(origin)) {
                relayBridgeRef?.removeCredentialsForOrigin(origin);
              }
            }
          } catch {
            // Ignore malformed remove target
          }
          await loadWelcomeScreen(win);
          rebuildMenu();
        })();
      }
    });

    const mainAltGraphTracker = createAltGraphStateTracker();
    (win.webContents as { on?: (event: string, listener: (...args: unknown[]) => void) => unknown }).on?.(
      'did-start-navigation',
      (eventOrDetails, rawUrl, isInPlace, isMainFrame) => {
        const details = eventOrDetails as { url?: unknown; isSameDocument?: unknown; isMainFrame?: unknown } | undefined;
        const navUrl = typeof rawUrl === 'string'
          ? rawUrl
          : typeof details?.url === 'string'
            ? details.url
            : null;
        const navInPlace = typeof isInPlace === 'boolean'
          ? isInPlace
          : typeof details?.isSameDocument === 'boolean'
            ? details.isSameDocument
            : false;
        const navIsMain = typeof isMainFrame === 'boolean'
          ? isMainFrame
          : typeof details?.isMainFrame === 'boolean'
            ? details.isMainFrame
            : true;
        pendingOpenLocalAutomation.onDidStartNavigation(win, navUrl, navInPlace, navIsMain);
      },
    );
    win.webContents.on('did-navigate', () => {
      mainAltGraphTracker.reset();
      controller.notifyDidNavigate();
      resetWindowMenuShortcutSuppression(mainWebContents);
      reconcileChildShortcutCapture();
      deepLinkController.onDidNavigate(controller.currentTrustedOrigin());
      pendingOpenLocalAutomation.onDidNavigate(win, controller.currentTrustedOrigin());
      void voice.stopRemoteSession({ sessionId: '*', abort: true });
      void voice.revokeRendererCaptures?.();
      if (!controller.currentTrustedOrigin()) {
        void voice.stopListening({ abort: true });
      }
      clearGlobalVoiceTargetAndPending('navigation');
      activePrimaryAccountUserId = null;
      captureRendererEpoch += 1;
      relayBridgeRef?.onActiveScopeChanged();
      screenCaptureControllerRef?.onActiveScopeChanged('navigation');
      void downloads.cleanupOriginMismatch(controller.currentTrustedOrigin());
      void authController.dispose('navigation');
      void tcpTunnelController.closeAll();
      localNodeController.invalidateOriginContext();
      windowRecovery.noteNavigation();
      rebuildMenu();
    });

    (win.webContents as { on?: (event: string, listener: (...args: unknown[]) => void) => unknown }).on?.(
      'render-process-gone',
      (_event, rawDetails) => {
        mainAltGraphTracker.reset();
        resetWindowMenuShortcutSuppression(mainWebContents);
        reconcileChildShortcutCapture();
        deepLinkController.clearRendererReady();
        pendingOpenLocalAutomation.clear('renderer_gone');
        clearGlobalVoiceTargetAndPending('renderer_gone');
        activePrimaryAccountUserId = null;
        captureRendererEpoch += 1;
        relayBridgeRef?.onActiveScopeChanged();
        screenCaptureControllerRef?.onActiveScopeChanged('renderer_gone');
        void voice.stopRemoteSession({ sessionId: '*', abort: true });
        void voice.revokeRendererCaptures?.();
        void authController.dispose('renderer_gone');
        void tcpTunnelController.closeAll();
        windowRecovery.onRenderProcessGone(rawDetails as RenderProcessGoneDetails | undefined);
      },
    );

    win.webContents.on('did-finish-load', () => {
      const origin = controller.currentTrustedOrigin();
      if (origin) {
        bypassLocalBundleOnce = false;
        void syncLocaleFromOriginCookies(origin);
        void webBundle.checkAndStageOrigin(origin).catch(() => {});
      }
      windowRecovery.onDidFinishLoad();
      deepLinkController.onDidFinishLoad(origin);
      pendingOpenLocalAutomation.onDidFinishLoad(win, origin);
      localNodeController.notifyChanged();
      deps.onMainWindowDidFinishLoad?.();
    });

    (win.webContents as { on?: (event: string, listener: (...args: unknown[]) => void) => unknown }).on?.(
      'did-fail-load',
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (isMainFrame === false || errorCode === -3) return;
        const activeOrigin = controller.getActiveOrigin();
        if (!activeOrigin) return;
        if (typeof validatedURL === 'string' && validatedURL) {
          try {
            if (new URL(validatedURL).origin !== activeOrigin) return;
          } catch {
            return;
          }
        }
        bypassLocalBundleOnce = false;
        const wasActiveBundle = webBundle.hasActiveBundle(activeOrigin);
        if (wasActiveBundle) {
          webBundle.invalidateActiveForOrigin(activeOrigin);
        }
        windowRecovery.onDidFailLoad({
          errorCode: Number(errorCode),
          errorDescription: typeof errorDescription === 'string' ? errorDescription : undefined,
          validatedURL: typeof validatedURL === 'string' ? validatedURL : undefined,
          isMainFrame: typeof isMainFrame === 'boolean' ? isMainFrame : undefined,
          invalidatedActiveBundle: wasActiveBundle,
        });
      },
    );

    win.webContents.on('focus', () => {
      mainAltGraphTracker.reset();
      if (win.isDestroyed()) return;
      if (win.isMinimized?.()) {
        win.restore?.();
      }
    });

    (win.webContents as { on?: (event: string, listener: () => void) => unknown }).on?.('blur', () => {
      mainAltGraphTracker.reset();
    });

    win.webContents.on('before-input-event', (event, input) => {
      if (mainAltGraphTracker.handleInput(input)) {
        return;
      }
      if (shortcutRecordingActive || remoteDesktopCaptureWebContents.has(mainWebContents)) return;
      const altGraphActive = mainAltGraphTracker.isAltGraphActive();
      if (handleGlobalVoiceBeforeInput(event, input, { altGraphActive })) return;
      const action = matchPcAppMenuShortcut(input, deps.platform, { altGraphActive });
      if (!action) return;
      if (action === 'open-settings' && !controller.currentTrustedOrigin()) {
        return;
      }
      event.preventDefault();
      if (input.isAutoRepeat) return;
      switch (action) {
        case 'switch-server':
          void showServerPicker();
          break;
        case 'add-server':
          void handleAddServer();
          break;
        case 'open-settings':
          (deps.onOpenSettings ?? handleOpenSettings)();
          break;
        case 'reload':
          handleReload();
          break;
        case 'force-reload':
          handleForceReload();
          break;
        case 'toggle-devtools':
          handleToggleDevTools();
          break;
      }
    });

    if (win.webContents.session.cookies) {
      bind.attachCookies(win.webContents.session.cookies);
      win.webContents.session.cookies.on('changed', (_event, cookie, cause, removed) => {
        const origin = controller.currentTrustedOrigin();
        if (!origin) return;
        if (!removed && sameOriginNamedCookie(cookie, origin, PC_APP_LOCALE_COOKIE)) {
          const parsed = parseLocaleCookieValue(cookie.value);
          if (parsed) {
            void applyLocale(parsed, true);
          }
          return;
        }
        const isSession = sameOriginNamedCookie(cookie, origin, COOKIE_SESSION);
        const isCsrf = sameOriginNamedCookie(cookie, origin, COOKIE_CSRF);
        if (!isSession && !isCsrf) return;
        if (removed) {
          if (isSession && cause !== 'overwrite') {
            localNodeController.notifyAuthSessionEnded(origin);
          }
          return;
        }
        if (isSession) {
          localNodeController.notifyAuthSessionCookieUpdated(origin, cookie.value);
        }
        void localNodeController.tryAutoClaimLocalNode();
      });
    }

    controller.onDidNavigateTrustedOrigin((origin) => {
      void syncLocaleFromOriginCookies(origin);
      void localNodeController.tryAutoClaimLocalNode();
    });

    win.on('closed', () => {
      mainAltGraphTracker.reset();
      shortcutRecordingActive = false;
      trustedWindowWebContents.delete(mainWebContents);
      remoteDesktopCaptureWebContents.delete(mainWebContents);
      if (mainWindow === win) {
        for (const wc of Array.from(remoteDesktopCaptureWebContents)) {
          remoteDesktopCaptureWebContents.delete(wc);
          syncMenuShortcutSuppression(wc);
        }
        trustedWindowWebContents.clear();
      }
      // Closing the window only cleans up window-scoped state; voice stays alive
      // across macOS window closes and is disposed by shell.dispose() on app quit.
      deepLinkController.clearRendererReady();
      pendingOpenLocalAutomation.clear('closed', win);
      clearGlobalVoiceTargetAndPending('window_closed');
      activePrimaryAccountUserId = null;
      captureRendererEpoch += 1;
      relayBridgeRef?.onActiveScopeChanged();
      screenCaptureControllerRef?.onActiveScopeChanged('window_closed');
      void micTest.dispose();
      void voice.stopRemoteSession({ sessionId: '*', abort: true });
      void voice.revokeRendererCaptures?.();
      void downloads.cleanupOriginMismatch(null);
      void authController.dispose();
      void tcpTunnelController.closeAll();
      allowedDownloadWebContents.clear();
      if (mainWindow === win) {
        mainWindow = null;
      }
      windowRecovery.onWindowClosed();
      deps.onMainWindowClosed?.();
    });

    rebuildMenu();
    await loadWelcomeOrLastServer(win);
    rebuildMenu();
    void maybePromptHighAccuracyAsrUpgrade();
    return win;
  };

  const focusWindow = async (): Promise<ShellWindowLike | null> => {
    const win = await ensureWindow();
    if (win.isDestroyed()) return null;
    if (win.isMinimized?.()) {
      win.restore?.();
    }
    win.show?.();
    win.focus?.();
    deps.focusApp?.();
    return win;
  };

  let disposePromise: Promise<void> | null = null;
  const dispose = async (): Promise<void> => {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      // Synchronously release global shortcuts, overlay window, and unretained temp recordings first.
      screenCaptureControllerRef?.disposeSync();
      windowRecovery.dispose();
      deepLinkController.clearPending();
      pendingOpenLocalAutomation.clear('dispose');
      clearGlobalVoiceTargetAndPending('disposed');
      activePrimaryAccountUserId = null;
      captureRendererEpoch += 1;
      relayBridgeRef?.onActiveScopeChanged();
      allowedDownloadWebContents.clear();
      mainWindow = null;
      await Promise.allSettled([
        micTest.dispose(),
        voice.dispose(),
        downloads.dispose(),
        authController.dispose(),
        tcpTunnelController.dispose(),
      ]);
      if (deps.ipcMain) {
        voice.unregisterIpc(deps.ipcMain);
        downloads.unregisterIpc(deps.ipcMain);
        deps.autoUpdater?.unregisterIpc(deps.ipcMain);
        clipboardController.unregisterIpc(deps.ipcMain);
        deepLinkController.unregisterIpc(deps.ipcMain);
        authController.unregisterIpc(deps.ipcMain);
        tcpTunnelController.unregisterIpc(deps.ipcMain);
        localNodeController.unregisterIpc(deps.ipcMain);
        localAutomationController.unregisterIpc(deps.ipcMain);
        screenCaptureController.unregisterIpc(deps.ipcMain);
        relayBridge.unregisterIpc(deps.ipcMain);
        webBundle.unregisterIpc(deps.ipcMain);
        deps.ipcMain.removeHandler?.(PC_APP_SHORTCUTS_CHANNELS.setRecording);
        deps.ipcMain.removeHandler?.(PC_APP_SHORTCUTS_CHANNELS.setRemoteDesktopCapture);
        deps.ipcMain.removeHandler?.(PC_APP_THEME_CHANNELS.syncTheme);
        deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.setActiveTarget);
        deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.ackSendToActive);
        deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.setEnginePreference);
        deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.ackGlobalDictation);
        deps.ipcMain.removeHandler?.(PC_APP_VOICE_CHANNELS.globalDictationEvent);
      }
      resetMenuShortcutSuppression();
      localAutomationController.stop();
      screenCaptureController.dispose();
      bind.dispose();
      trustedWindowWebContents.clear();
    })();
    return disposePromise;
  };

  return {
    store,
    controller,
    bind,
    voice,
    downloads,
    clipboard: clipboardController,
    deepLink: deepLinkController,
    auth: authController,
    tcpTunnel: tcpTunnelController,
    localNode: localNodeController,
    localAutomation: localAutomationController,
    screenCapture: screenCaptureController,
    relayBridge,
    webBundle,
    getLocale: () => activeLocale,
    getWindow: () => mainWindow,
    getMainWindow: () => mainWindow,
    sendGlobalVoiceToActive,
    globalDictationBridge,
    ensureWindow,
    focusWindow,
    openLocalAutomation: handleOpenLocalAutomation,
    handleExternalDeepLink: (rawUrl, source = 'open') => deepLinkController.handleExternalUrl(rawUrl, source),
    handleExternalArgv: (argv, source = 'open') => deepLinkController.handleArgv(argv, source),
    showServerPicker,
    addAndSelectServer: async (rawUrl, label) => {
      deepLinkController.clearPending();
      await ensureWindow();
      const saved = store.addServer(rawUrl, label);
      const origin = await selectTrustedServer(saved.origin);
      rebuildMenu();
      return origin;
    },
    selectServer: handleSelectServer,
    removeServer: async (origin) => {
      const removed = store.removeServer(origin);
      if (removed) {
        relayBridgeRef?.removeCredentialsForOrigin(origin);
        rebuildMenu();
      }
      return removed;
    },
    rebuildMenu,
    checkLaunchAgent: () => bind.checkLaunchAgentOnStartup(),
    reconcileBundledDaemon: () => reconcileBundledDaemonOnStartup({
      platform: deps.platform,
      resourcesPath: deps.bindDeps?.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
      imcodesHome: deps.bindDeps?.imcodesHome,
      plistPath: deps.bindDeps?.plistPath,
      env: deps.bindDeps?.env,
      onStateChanged: () => {
        localNodeControllerRef?.notifyChanged();
      },
    }),
    recoverMainWindowIfNeeded: (trigger, reason) => windowRecovery.recoverMainWindowIfNeeded(trigger, reason),
    dispose,
  };
}
