import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  autoUpdater as nativeAutoUpdater,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import electronUpdater from 'electron-updater';
import {
  createPcAppAutoUpdater,
  prepareAuxiliaryWindowsForUpdateQuit,
  wireAutoUpdaterBeforeQuitForUpdate,
} from './auto-updater.js';
import {
  registerPcAppProtocolClient,
  replayPreReadyDeepLinkEvents,
  type PcAppDeepLinkPreReadyEvent,
} from './deep-link.js';
import { createPcAppGlobalVoice, type PcAppGlobalVoiceController } from './global-voice.js';
import { tPcApp } from './i18n.js';
import { createPcAppMacosMenuBarTicker, type PcAppMacosMenuBarTickerController } from './macos-menu-bar-ticker.js';
import {
  createElectronCaptureOverlayController,
  registerCaptureOverlayScheme,
} from './screen-capture-overlay.js';
import { installMainProcessCrashGuard, runGuardedSync } from './main-process-guard.js';
import {
  createPcAppMemoryPressureMonitor,
  type MemoryPressureWindowLike,
  type PcAppMemoryPressureMonitor,
} from './memory-pressure.js';
import { createAltGraphStateTracker } from './menu.js';
import { createPcAppShell, type PcAppShellInstance } from './shell.js';
import { PcAppStatusTickerStore } from './status-ticker-core.js';
import { createPcAppVoiceHud } from './voice-hud.js';
import {
  createPcAppWinStatusPill,
  type PcAppWinStatusPillController,
} from './win-status-pill.js';

const mainCrashGuard = installMainProcessCrashGuard({
  resolveLogFilePath: () => {
    try {
      return join(app.getPath('userData'), 'pc-app-crash-guard.log');
    } catch {
      return null;
    }
  },
});

function resolveRuntimeIconPath(): string | undefined {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, '../../build/icon.png'),
    join(process.resourcesPath ?? '', 'build', 'icon.png'),
  ];
  return candidates.find((p) => existsSync(p));
}

function createTrayIconImage(iconPath: string | undefined): Electron.NativeImage {
  if (iconPath && existsSync(iconPath)) {
    try {
      const loaded = nativeImage.createFromPath(iconPath);
      if (!loaded.isEmpty()) {
        return loaded.resize({ width: 16, height: 16 });
      }
    } catch {
      // Fall back to embedded icon below.
    }
  }
  const fallbackSvg =
    'data:image/svg+xml;utf8,'
    + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#1e293b"/><circle cx="5.5" cy="7.5" r="1.4" fill="#22d3ee"/><circle cx="10.5" cy="7.5" r="1.4" fill="#22d3ee"/><rect x="5" y="10.5" width="6" height="1.2" rx="0.6" fill="#94a3b8"/></svg>',
    );
  return nativeImage.createFromDataURL(fallbackSvg).resize({ width: 16, height: 16 });
}

function resolveRuntimePreloadPath(): string | undefined {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidate = resolve(moduleDir, 'preload.cjs');
  return existsSync(candidate) ? candidate : undefined;
}

export async function startPcApp(): Promise<void> {
  const gotSingleInstanceLock = typeof app.requestSingleInstanceLock === 'function'
    ? app.requestSingleInstanceLock()
    : true;
  if (!gotSingleInstanceLock) {
    app.quit();
    return;
  }

  let shellInstance: PcAppShellInstance | null = null;
  const preReadyEvents: PcAppDeepLinkPreReadyEvent[] = [];

  // Register open-url and second-instance before whenReady so macOS cold-launch URLs
  // and concurrent secondary-instance launches stay in exact arrival order.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (shellInstance) {
      void shellInstance.handleExternalDeepLink(url, 'open').catch((err) => {
        console.error('[pc-app deep-link] open-url failed:', err);
      });
    } else if (typeof url === 'string' && url.trim()) {
      preReadyEvents.push({ kind: 'open-url', url });
    }
  });

  app.on('second-instance', (_event, argv) => {
    if (shellInstance) {
      void shellInstance
        .handleExternalArgv(argv, 'open')
        .then((handled) => {
          if (!handled) {
            return shellInstance?.focusWindow();
          }
          return undefined;
        })
        .catch((err) => {
          console.error('[pc-app deep-link] second-instance failed:', err);
        });
      return;
    }
    if (Array.isArray(argv) && argv.length > 0) {
      preReadyEvents.push({ kind: 'second-instance', argv });
    }
  });

  // Register privileged capture overlay scheme before app.whenReady() so the isolated
  // overlay window has a secure context for getUserMedia and Range-streamed playback.
  registerCaptureOverlayScheme(protocol);
  await app.whenReady();
  registerPcAppProtocolClient(app, Boolean(process.defaultApp), process.argv, process.execPath);

  const appVersion = app.getVersion();
  if (appVersion) {
    process.env.IMCODES_PC_APP_VERSION = appVersion;
  }

  const runtimeIconPath = resolveRuntimeIconPath();
  if (process.platform === 'darwin' && runtimeIconPath && !app.isPackaged) {
    app.dock?.setIcon(runtimeIconPath);
  }

  let globalVoice: PcAppGlobalVoiceController | null = null;
  let statusTicker: (PcAppMacosMenuBarTickerController | PcAppWinStatusPillController) | null = null;
  let macosTicker: PcAppMacosMenuBarTickerController | null = null;
  let winStatusPill: PcAppWinStatusPillController | null = null;
  let memoryPressureMonitor: PcAppMemoryPressureMonitor | null = null;
  let detachDisplayGeometryListeners: (() => void) | null = null;
  const statusTickerStore = new PcAppStatusTickerStore(app.getPath('userData'));
  const voiceHud = createPcAppVoiceHud({
    getLocale: () => shellInstance?.getLocale() ?? app.getLocale(),
    getWebContents: () => {
      const win = shellInstance?.getMainWindow();
      return win && !win.isDestroyed() ? win.webContents : null;
    },
  });
  const disposeAuxiliaryControllers = (): void => {
    runGuardedSync('dispose.screenCapture', () => shellInstance?.screenCapture.disposeSync(), mainCrashGuard.reportError);
    runGuardedSync('dispose.displayGeometry', () => detachDisplayGeometryListeners?.(), mainCrashGuard.reportError);
    runGuardedSync('dispose.memoryPressure', () => memoryPressureMonitor?.dispose(), mainCrashGuard.reportError);
    runGuardedSync('dispose.statusTicker', () => statusTicker?.dispose(), mainCrashGuard.reportError);
    runGuardedSync('dispose.globalVoice', () => {
      if (globalVoice) {
        void globalVoice.dispose().catch((err) => mainCrashGuard.reportError('dispose.globalVoice.async', err));
      }
    }, mainCrashGuard.reportError);
    runGuardedSync('dispose.voiceHud', () => voiceHud.dispose(), mainCrashGuard.reportError);
  };
  const teardownAuxiliaryWindowsForQuit = (): void => {
    prepareAuxiliaryWindowsForUpdateQuit({
      disposeControllers: [
        () => shellInstance?.screenCapture.disposeSync(),
        () => detachDisplayGeometryListeners?.(),
        () => memoryPressureMonitor?.dispose(),
        () => statusTicker?.dispose(),
        () => {
          void globalVoice?.dispose();
        },
        () => voiceHud.dispose(),
      ],
      getAllWindows: () => BrowserWindow.getAllWindows(),
      getMainWindow: () => shellInstance?.getMainWindow() as unknown as BrowserWindow | null,
    });
  };
  const unwireBeforeQuitForUpdate = wireAutoUpdaterBeforeQuitForUpdate(
    nativeAutoUpdater,
    teardownAuxiliaryWindowsForQuit,
  );
  const autoUpdaterController = createPcAppAutoUpdater({
    isPackaged: app.isPackaged,
    platform: process.platform,
    currentVersion: appVersion,
    resourcesPath: process.resourcesPath,
    updater: app.isPackaged ? electronUpdater.autoUpdater : undefined,
    onBeforeQuitForUpdate: teardownAuxiliaryWindowsForQuit,
    getLocale: () => shellInstance?.getLocale() ?? app.getLocale(),
    showMessageBox: async (options) => {
      const win = shellInstance?.getMainWindow() as unknown as BrowserWindow | null;
      if (win && !win.isDestroyed()) {
        return dialog.showMessageBox(win, options);
      }
      return dialog.showMessageBox(options);
    },
    sendToRenderer: (channel, payload) => {
      if (!shellInstance?.controller.currentTrustedOrigin()) return;
      const win = shellInstance.getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send?.(channel, payload);
      }
    },
    setProgressBar: (progress) => {
      try {
        const win = shellInstance?.getMainWindow() as unknown as BrowserWindow | null;
        if (win && !win.isDestroyed()) {
          win.setProgressBar(progress);
        }
      } catch {
        // Ignore progress bar errors when the window is destroyed or unavailable.
      }
    },
  });

  const attachGlobalVoicePopoverKeyInput = (win: BrowserWindow): BrowserWindow => {
    const altGraphTracker = createAltGraphStateTracker();
    win.on('blur', () => altGraphTracker.reset());
    win.on('hide', () => altGraphTracker.reset());
    win.webContents.on('focus', () => altGraphTracker.reset());
    win.webContents.on('blur', () => altGraphTracker.reset());
    win.webContents.on('before-input-event', (event, input) => {
      if (altGraphTracker.handleInput(input)) return;
      if (globalVoice?.handleForegroundKeyInput(input, { altGraphActive: altGraphTracker.isAltGraphActive() })) {
        event.preventDefault();
      }
    });
    return win;
  };

  const pcShell = createPcAppShell({
    platform: process.platform,
    appName: 'IM.codes',
    userDataDir: app.getPath('userData'),
    welcomeLocale: app.getLocale(),
    preloadPath: resolveRuntimePreloadPath(),
    ipcMain,
    autoUpdater: autoUpdaterController,
    writeClipboardText: (text) => clipboard.writeText(text),
    readClipboardText: () => clipboard.readText(),
    safeStorage,
    relayFetch: (input, init) => net.fetch(input, init),
    onLocaleChanged: (locale) => {
      voiceHud.setLocale(locale);
      statusTicker?.setLocale(locale);
    },
    onCheckForUpdates: () => {
      void autoUpdaterController.checkForUpdatesManual();
    },
    getGlobalVoiceEnabled: () => globalVoice?.isEnabled() ?? true,
    onToggleGlobalVoice: (enabled) => {
      void globalVoice?.setEnabled(enabled).then((nextEnabled) => {
        if (nextEnabled && process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
          promptAccessibilityPermission(false);
        }
      });
    },
    onGlobalVoiceActiveTarget: (target) => {
      globalVoice?.setActiveTarget(target);
    },
    onGlobalVoiceKeyInput: (input, options) => globalVoice?.handleForegroundKeyInput(input, options) ?? false,
    getStatusTickerEnabled: () => statusTicker?.isEnabled() ?? false,
    onToggleStatusTicker: (enabled) => {
      statusTicker?.setEnabled(enabled);
      pcShell.rebuildMenu();
    },
    onDesktopStatusSnapshot: (snapshot) => {
      statusTicker?.setSnapshot(snapshot);
    },
    onMainWindowDidFinishLoad: () => {
      macosTicker?.notifyMainWindowReady();
    },
    onMainWindowClosed: () => {
      if (process.platform === 'win32') {
        winStatusPill?.dispose();
      }
    },
    onSyncTheme: (mode, resolved, win) => {
      nativeTheme.themeSource = mode;
      if (win && !win.isDestroyed()) {
        win.setBackgroundColor?.(resolved === 'light' ? '#f8fafc' : '#0a0e1a');
      }
    },
    voiceDeps: {
      resourcesPath: process.resourcesPath,
      speechModelsDir: join(app.getPath('appData'), 'imcodes-pc-app', 'speech-models'),
      locale: app.getLocale(),
      getMediaAccessStatus: process.platform === 'darwin'
        ? (mediaType) => systemPreferences.getMediaAccessStatus(mediaType)
        : undefined,
      askForMediaAccess: process.platform === 'darwin'
        ? (mediaType) => systemPreferences.askForMediaAccess(mediaType)
        : undefined,
      openSystemUrl: (url) => shell.openExternal(url),
      useResidentMlxWorker: true,
      onVoiceEvent: (ev) => {
        if (!globalVoice?.isActive()) {
          voiceHud.handleEvent(ev);
        }
      },
    },
    createMainWindow: (opts) =>
      new BrowserWindow({
        ...opts,
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0e1a' : '#f8fafc',
        ...(runtimeIconPath ? { icon: runtimeIconPath } : {}),
      }),
    createPromptWindow: (opts) => {
      const parent = pcShell.getWindow();
      return new BrowserWindow({
        ...opts,
        ...(runtimeIconPath ? { icon: runtimeIconPath } : {}),
        ...(parent && !parent.isDestroyed() ? { parent: parent as unknown as BrowserWindow } : {}),
      });
    },
    setApplicationMenu: (template) => {
      const menu = Menu.buildFromTemplate(template as MenuItemConstructorOptions[]);
      Menu.setApplicationMenu(menu);
    },
    openExternal: (url) => shell.openExternal(url),
    showSaveDialogSync: (win, defaultPath) =>
      dialog.showSaveDialogSync(win as unknown as BrowserWindow, { defaultPath }),
    getDefaultDownloadsDir: () => app.getPath('downloads'),
    showSaveDialog: async (sender, { defaultPath }) => {
      const ownerWin =
        BrowserWindow.fromWebContents(sender as WebContents) ??
        (pcShell.getMainWindow() as unknown as BrowserWindow | null);
      const res = ownerWin && !ownerWin.isDestroyed()
        ? await dialog.showSaveDialog(ownerWin, { defaultPath })
        : await dialog.showSaveDialog({ defaultPath });
      return { canceled: res.canceled, filePath: res.filePath };
    },
    showItemInFolder: (filePath) => {
      shell.showItemInFolder(filePath);
    },
    showMessageBox: (win, options) =>
      dialog.showMessageBox(win as unknown as BrowserWindow, options),
    showNotification: ({ title, body }) => {
      if (Notification.isSupported()) {
        const notification = new Notification({ title, body });
        notification.on('click', () => {
          void pcShell.focusWindow();
        });
        notification.show();
      }
    },
    focusApp: () => {
      if (process.platform === 'darwin') {
        app.focus({ steal: true });
      } else {
        app.focus();
      }
    },
    bindDeps: {
      resourcesPath: process.resourcesPath,
    },
    getDisplayMediaSources: async () => {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 0, height: 0 },
      });
      return sources.map((source) => ({
        id: source.id,
        name: source.name,
        display_id: source.display_id,
      }));
    },
    getPrimaryDisplayId: () => {
      try {
        return String(screen.getPrimaryDisplay().id);
      } catch {
        return null;
      }
    },
    screenCaptureDeps: {
      globalShortcut,
      getScreenPermissionStatus: () => {
        if (process.platform !== 'darwin') return 'granted';
        try {
          const st = systemPreferences.getMediaAccessStatus('screen');
          if (st === 'granted' || st === 'denied' || st === 'restricted' || st === 'not-determined') return st;
          return 'unknown';
        } catch {
          return 'unknown';
        }
      },
      requestScreenPermissionRegistration: async () => {
        if (process.platform !== 'darwin') return;
        try {
          await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 1, height: 1 },
          });
        } catch {
          // Expected when macOS denies initial probe; the probe itself registers IM.codes.app in TCC.
        }
      },
      openExternalUrl: (url) => shell.openExternal(url),
      copyTextToClipboard: async (text) => {
        await clipboard.writeText(text);
      },
      copyPngBufferToClipboard: async (buf) => {
        const img = nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) {
          throw new Error('invalid_image');
        }
        await clipboard.write([
          new ClipboardItem({ 'image/png': new Blob([new Uint8Array(buf)], { type: 'image/png' }) }),
        ]);
      },
      copyVideoFileToClipboard: async (filePath) => {
        try {
          if (process.platform === 'darwin') {
            await new Promise<void>((resolve, reject) => {
              execFile(
                'osascript',
                ['-e', 'on run argv', '-e', 'set the clipboard to (POSIX file (item 1 of argv))', '-e', 'end run', '--', filePath],
                { timeout: 5_000 },
                (err) => (err ? reject(err) : resolve()),
              );
            });
            return { ok: true };
          }
          if (process.platform === 'win32') {
            await new Promise<void>((resolve, reject) => {
              execFile(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:IMCODES_CLIPBOARD_PATH'],
                { timeout: 5_000, windowsHide: true, env: { ...process.env, IMCODES_CLIPBOARD_PATH: filePath } },
                (err) => (err ? reject(err) : resolve()),
              );
            });
            return { ok: true };
          }
          return { ok: false, error: 'copy_video_unsupported' };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'copy_video_failed' };
        }
      },
      showNotification: (title, body) => {
        if (Notification.isSupported()) {
          new Notification({ title, body }).show();
        }
      },
      overlayFactory: (host) =>
        createElectronCaptureOverlayController(host, {
          BrowserWindow,
          desktopCapturer,
          screen,
          ipcMain,
          dialog,
          sessionFromPartition: (partition) => session.fromPartition(partition),
          preloadPath: join(dirname(fileURLToPath(import.meta.url)), 'capture-overlay-preload.cjs'),
          rendererScriptPath: join(dirname(fileURLToPath(import.meta.url)), 'capture-overlay-renderer.js'),
        }),
    },
  });

  shellInstance = pcShell;
  voiceHud.setLocale(pcShell.getLocale());
  memoryPressureMonitor = createPcAppMemoryPressureMonitor({
    getAppMetrics: () => app.getAppMetrics(),
    getMainWindow: () => pcShell.getMainWindow() as unknown as MemoryPressureWindowLike | null,
    getTrustedOrigin: () => pcShell.controller.currentTrustedOrigin(),
    log: (message) => pcShell.voice.appendLog(message),
  });

  const getWorkAreaForAnchor = (anchor?: { x: number; y: number; width: number; height: number }) => {
    if (anchor) {
      return screen.getDisplayNearestPoint({
        x: Math.round(anchor.x + anchor.width / 2),
        y: Math.round(anchor.y + anchor.height / 2),
      }).workArea;
    }
    return screen.getPrimaryDisplay().workArea;
  };

  const handleOpenLocalAutomationFromTray = () => {
    void pcShell.focusWindow()
      .then(() => {
        pcShell.openLocalAutomation();
      })
      .catch((err) => {
        console.error('[pc-app status-ticker] openLocalAutomation failed:', err);
      });
  };

  if (process.platform === 'darwin') {
    macosTicker = createPcAppMacosMenuBarTicker({
      platform: process.platform,
      store: statusTickerStore,
      iconPath: runtimeIconPath ?? null,
      getLocale: () => pcShell.getLocale(),
      getWorkArea: getWorkAreaForAnchor,
      createTray: (icon) => new Tray(createTrayIconImage(icon ?? undefined)),
      getFallbackImage: () => createTrayIconImage(runtimeIconPath ?? undefined),
      buildContextMenu: (template) => Menu.buildFromTemplate(template as MenuItemConstructorOptions[]),
      executeInRenderer: async (code) => {
        const win = pcShell.getMainWindow();
        if (!win || win.isDestroyed()) return null;
        return win.webContents.executeJavaScript?.(code);
      },
      nativeImageFromDataUrl: (dataUrl) => {
        const commaIdx = dataUrl.indexOf(',');
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';
        if (!base64) return null;
        const img = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'), { scaleFactor: 2 });
        return img.isEmpty() ? null : img;
      },
      createPopoverWindow: (opts) => attachGlobalVoicePopoverKeyInput(new BrowserWindow(opts)),
      onFocusMainWindow: () => {
        void pcShell.focusWindow().catch((err) => {
          console.error('[pc-app status-ticker] focusWindow failed:', err);
        });
      },
      onOpenLocalAutomation: handleOpenLocalAutomationFromTray,
      onEnabledChanged: () => pcShell.rebuildMenu(),
    });
    statusTicker = macosTicker;
  } else if (process.platform === 'win32') {
    winStatusPill = createPcAppWinStatusPill({
      platform: process.platform,
      store: statusTickerStore,
      iconPath: runtimeIconPath ?? null,
      getLocale: () => pcShell.getLocale(),
      getWorkArea: getWorkAreaForAnchor,
      createWindow: (opts) => new BrowserWindow(opts),
      createPopoverWindow: (opts) => attachGlobalVoicePopoverKeyInput(new BrowserWindow(opts)),
      onFocusMainWindow: () => {
        void pcShell.focusWindow().catch((err) => {
          console.error('[pc-app status-pill] focusWindow failed:', err);
        });
      },
      onOpenLocalAutomation: handleOpenLocalAutomationFromTray,
      onEnabledChanged: () => pcShell.rebuildMenu(),
    });
    statusTicker = winStatusPill;
  }

  const handleDisplayGeometryChanged = () => {
    macosTicker?.repositionForDisplayChange?.();
    winStatusPill?.repositionForDisplayChange();
  };
  if (macosTicker || winStatusPill) {
    screen.on('display-metrics-changed', handleDisplayGeometryChanged);
    screen.on('display-added', handleDisplayGeometryChanged);
    screen.on('display-removed', handleDisplayGeometryChanged);
    let detached = false;
    detachDisplayGeometryListeners = () => {
      if (detached) return;
      detached = true;
      screen.off('display-metrics-changed', handleDisplayGeometryChanged);
      screen.off('display-added', handleDisplayGeometryChanged);
      screen.off('display-removed', handleDisplayGeometryChanged);
    };
  }

  const ACCESSIBILITY_SETTINGS_URL =
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
  let lastAccessibilityPromptAt = 0;
  function promptAccessibilityPermission(copiedToClipboard: boolean): void {
    if (process.platform !== 'darwin') return;
    const now = Date.now();
    if (now - lastAccessibilityPromptAt < 30_000) return;
    lastAccessibilityPromptAt = now;
    try {
      systemPreferences.isTrustedAccessibilityClient(true);
    } catch {
      // Ignore prompt errors if Accessibility API is unavailable.
    }
    if (Notification.isSupported()) {
      const locale = pcShell.getLocale();
      const notification = new Notification({
        title: tPcApp(locale, 'globalVoice.accessibilityDenied.title'),
        body: tPcApp(
          locale,
          copiedToClipboard
            ? 'globalVoice.accessibilityDenied.bodyCopied'
            : 'globalVoice.accessibilityDenied.body',
        ),
      });
      notification.on('click', () => {
        void shell.openExternal(ACCESSIBILITY_SETTINGS_URL);
      });
      notification.show();
    }
    void shell.openExternal(ACCESSIBILITY_SETTINGS_URL).catch(() => {});
  }

  globalVoice = createPcAppGlobalVoice({
    platform: process.platform,
    userDataDir: app.getPath('userData'),
    resourcesPath: process.resourcesPath,
    getLocale: () => pcShell.getLocale(),
    getMainWindow: () => pcShell.getMainWindow(),
    getSpeechHelperPath: () => pcShell.voice.getSpeechHelperPath(),
    voice: pcShell.voice,
    remoteDictation: pcShell.globalDictationBridge,
    createOverlayWindow: (opts) => new BrowserWindow(opts),
    getOverlayWorkArea: () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
    onStateChanged: () => pcShell.rebuildMenu(),
    onWinOverlayBoundsChanged: (bounds) => {
      winStatusPill?.setAvoidRect(bounds);
    },
    log: (message) => pcShell.voice.appendLog(message),
    sendToActiveSession: (request) => pcShell.sendGlobalVoiceToActive(request),
    onSendToActiveSuccess: (_text, sessionLabel) => {
      if (Notification.isSupported()) {
        const locale = pcShell.getLocale();
        new Notification({
          title: tPcApp(locale, 'globalVoice.sendToActiveSuccess.title'),
          body: tPcApp(locale, 'globalVoice.sendToActiveSuccess.body', { session: sessionLabel || 'IM.codes' }),
        }).show();
      }
    },
    onSendToActiveFallback: (text, reason, sessionLabel) => {
      if (text) {
        clipboard.writeText(text);
      }
      if (Notification.isSupported()) {
        const locale = pcShell.getLocale();
        if (reason === 'no_active_session') {
          new Notification({
            title: tPcApp(locale, 'globalVoice.sendToActiveFallback.title'),
            body: tPcApp(locale, 'globalVoice.sendToActiveFallback.body'),
          }).show();
        } else {
          new Notification({
            title: tPcApp(locale, 'globalVoice.sendToActiveFailed.title'),
            body: tPcApp(locale, 'globalVoice.sendToActiveFailed.body', { session: sessionLabel || 'IM.codes' }),
          }).show();
        }
      }
    },
    onAccessibilityDenied: (text) => {
      if (text) {
        clipboard.writeText(text);
      }
      promptAccessibilityPermission(Boolean(text));
    },
    onUipiDenied: (text) => {
      if (text) {
        clipboard.writeText(text);
      }
      if (Notification.isSupported()) {
        const locale = pcShell.getLocale();
        new Notification({
          title: tPcApp(locale, 'globalVoice.uipiDenied.title'),
          body: tPcApp(locale, 'globalVoice.uipiDenied.bodyCopied'),
        }).show();
      }
    },
  });
  replayPreReadyDeepLinkEvents(pcShell.deepLink, process.argv, preReadyEvents);
  preReadyEvents.length = 0;

  pcShell.rebuildMenu();
  globalVoice.start();
  pcShell.screenCapture.start();
  statusTicker?.setLocale(pcShell.getLocale());
  statusTicker?.start();

  const handleChildProcessGone = (_event: Electron.Event, details: Electron.Details) => {
    runGuardedSync('event.child-process-gone', () => {
      if (details?.type === 'GPU' && details.reason !== 'clean-exit') {
        void pcShell.recoverMainWindowIfNeeded('gpu-gone', details.reason).catch((err) => {
          mainCrashGuard.reportError('event.child-process-gone.recover', err);
        });
      }
    }, mainCrashGuard.reportError);
  };
  const handlePowerResume = () => {
    runGuardedSync('event.power-resume', () => {
      void pcShell.recoverMainWindowIfNeeded('power-resume').catch((err) => {
        mainCrashGuard.reportError('event.power-resume.recover', err);
      });
    }, mainCrashGuard.reportError);
  };
  const handleScreenUnlock = () => {
    runGuardedSync('event.screen-unlock', () => {
      pcShell.localAutomation.notifyPcLockState(false);
      void pcShell.recoverMainWindowIfNeeded('screen-unlock').catch((err) => {
        mainCrashGuard.reportError('event.screen-unlock.recover', err);
      });
    }, mainCrashGuard.reportError);
  };
  const handleScreenLock = () => {
    runGuardedSync('event.screen-lock', () => {
      pcShell.localAutomation.notifyPcLockState(true);
    }, mainCrashGuard.reportError);
  };
  app.on('child-process-gone', handleChildProcessGone);
  powerMonitor?.on?.('resume', handlePowerResume);
  powerMonitor?.on?.('lock-screen', handleScreenLock);
  powerMonitor?.on?.('unlock-screen', handleScreenUnlock);

  try {
    await pcShell.ensureWindow();
    memoryPressureMonitor.start();
    if (pcShell.deepLink.peekPendingTargetOrigin() !== null) {
      await pcShell.focusWindow();
    }
  } catch (err) {
    console.error('[pc-app startup] window initialization failed:', err);
  }
  await pcShell.checkLaunchAgent();
  // Non-blocking background sync: upgrades/restarts any older PC App-managed bundled daemon
  // without ever delaying startup or disturbing global npm/dev daemons.
  void pcShell.reconcileBundledDaemon().catch((err) => {
    console.warn('[pc-app startup] bundled daemon sync failed:', err);
  });
  autoUpdaterController.start();

  app.on('before-quit', () => {
    runGuardedSync('before-quit.detachListeners', () => {
      app.off?.('child-process-gone', handleChildProcessGone);
      powerMonitor?.off?.('resume', handlePowerResume);
      powerMonitor?.off?.('lock-screen', handleScreenLock);
      powerMonitor?.off?.('unlock-screen', handleScreenUnlock);
    }, mainCrashGuard.reportError);
    runGuardedSync('before-quit.unwireUpdater', () => unwireBeforeQuitForUpdate(), mainCrashGuard.reportError);
    runGuardedSync('before-quit.disposeAux', () => disposeAuxiliaryControllers(), mainCrashGuard.reportError);
    runGuardedSync('before-quit.disposeUpdater', () => autoUpdaterController.dispose(), mainCrashGuard.reportError);
    runGuardedSync('before-quit.disposeShell', () => {
      void pcShell.dispose().catch((err) => mainCrashGuard.reportError('before-quit.disposeShell.async', err));
    }, mainCrashGuard.reportError);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void pcShell.ensureWindow().catch((err) => {
        mainCrashGuard.reportError('activate.ensureWindow', err);
      });
    } else {
      void pcShell.focusWindow().catch((err) => {
        mainCrashGuard.reportError('activate.focusWindow', err);
      });
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
