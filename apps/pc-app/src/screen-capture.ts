import { randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import {
  PC_APP_SCREEN_CAPTURE_CHANNELS,
  PC_SCREEN_CAPTURE_LIMITS,
  createDefaultPcScreenCaptureConfig,
  normalizePcScreenCaptureConfig,
  sanitizeTargetSessions,
  type PcCaptureDeliveryAck,
  type PcCaptureDeliveryRequest,
  type PcCapturePermissionStatus,
  type PcCaptureTargetSession,
  type PcCaptureTranslateCapabilities,
  type PcScreenCaptureCommandResult,
  type PcScreenCaptureConfig,
  type PcScreenCaptureState,
} from './shared-pc-screen-capture.js';
import {
  createScreenOcrTranslateEngine,
  type ScreenOcrTranslateEngine,
} from './screen-ocr-translate.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export { PC_APP_SCREEN_CAPTURE_CHANNELS };

const CONFIG_FILE_NAME = 'screen-capture.json';
const CAPTURES_DIR_NAME = 'captures';
const MAC_SCREEN_CAPTURE_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

export interface GlobalShortcutLike {
  register: (accelerator: string, callback: () => void) => boolean;
  unregister: (accelerator: string) => void;
  isRegistered?: (accelerator: string) => boolean;
}

export interface CaptureOverlayControllerLike {
  openScreenshotOverlay: () => Promise<void>;
  openRecordingOverlay: () => Promise<void>;
  stopActiveRecording: () => boolean;
  isRecordingActive: () => boolean;
  isOverlayOpen: () => boolean;
  close: () => void;
}

export interface ScreenCaptureControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  userDataDir: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string | null;
  sendToRenderer?: (channel: string, payload: unknown) => void;
  globalShortcut?: GlobalShortcutLike | null;
  getScreenPermissionStatus?: () => PcCapturePermissionStatus;
  openExternalUrl?: (url: string) => Promise<void> | void;
  copyTextToClipboard?: (text: string) => void;
  copyPngBufferToClipboard?: (buf: Buffer) => void;
  showNotification?: (title: string, body: string) => void;
  focusMainWindow?: () => Promise<void> | void;
  ocrEngine?: ScreenOcrTranslateEngine;
  overlayFactory?: (host: CaptureOverlayHostApi) => CaptureOverlayControllerLike;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface CaptureOverlayHostApi {
  getConfig: () => PcScreenCaptureConfig;
  getTargetSessions: () => PcCaptureTargetSession[];
  getCapabilities: () => Promise<PcCaptureTranslateCapabilities>;
  recognizePng: ScreenOcrTranslateEngine['recognizePng'];
  translateText: (text: string, targetLang?: string) => ReturnType<ScreenOcrTranslateEngine['translateText']>;
  deliverCapture: (req: Omit<PcCaptureDeliveryRequest, 'requestId'>) => Promise<PcCaptureDeliveryAck>;
  copyPng: (pngBase64: string) => { ok: boolean; error?: string };
  copyText: (text: string) => { ok: boolean; error?: string };
  saveCaptureFileTo: (srcFilePath: string, destFilePath: string) => { ok: boolean; error?: string };
  saveBufferWithDialog: (opts: { data?: Buffer; filePath?: string; defaultName: string; mimeType: string }) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
  openRecordingStream: (ext: 'mp4' | 'webm') => { ok: true; streamId: string; filePath: string } | { ok: false; error: string };
  appendRecordingChunk: (streamId: string, chunk: Uint8Array) => { ok: boolean; bytesWritten: number; error?: string };
  finishRecordingStream: (streamId: string) => { ok: boolean; filePath?: string; bytesWritten?: number; error?: string };
  abortRecordingStream: (streamId: string) => void;
  onOverlayStateChanged: () => void;
}

export interface ScreenCaptureController {
  start: () => void;
  stop: () => void;
  dispose: () => void;
  getState: () => Promise<PcScreenCaptureState>;
  updateConfig: (rawConfig: unknown) => Promise<PcScreenCaptureCommandResult>;
  startScreenshot: () => Promise<PcScreenCaptureCommandResult>;
  startRecording: () => Promise<PcScreenCaptureCommandResult>;
  stopRecording: () => Promise<PcScreenCaptureCommandResult>;
  checkPermission: () => PcCapturePermissionStatus;
  openPermissionSettings: () => Promise<void>;
  syncTargetSessions: (sessions: unknown) => PcCaptureTargetSession[];
  getCapabilities: () => Promise<PcCaptureTranslateCapabilities>;
  deliverCapture: (req: Omit<PcCaptureDeliveryRequest, 'requestId'>) => Promise<PcCaptureDeliveryAck>;
  handleDeliveryAck: (ack: PcCaptureDeliveryAck) => void;
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
}

interface ActiveRecordingStream {
  streamId: string;
  filePath: string;
  fd: number;
  bytesWritten: number;
}

function emptyCapabilities(): PcCaptureTranslateCapabilities {
  return {
    ocrAvailable: false,
    ocrEngine: 'none',
    translateAvailable: false,
    translateEngine: null,
    availableEngines: [],
    error: null,
  };
}

export function createPcAppScreenCaptureController(
  deps: ScreenCaptureControllerDeps,
): ScreenCaptureController {
  const platform = deps.platform ?? process.platform;
  const configPath = path.join(deps.userDataDir, CONFIG_FILE_NAME);
  const capturesDir = path.join(deps.userDataDir, CAPTURES_DIR_NAME);
  const logFn = deps.log ?? (() => {});
  const ocrEngine = deps.ocrEngine ?? createScreenOcrTranslateEngine({
    platform,
    env: deps.env,
    resourcesPath: deps.resourcesPath,
  });

  let currentConfig: PcScreenCaptureConfig = loadConfigFromDisk();
  let targetSessions: PcCaptureTargetSession[] = [];
  let cachedCapabilities: PcCaptureTranslateCapabilities = emptyCapabilities();
  let registeredScreenshotAccel: string | null = null;
  let registeredRecordAccel: string | null = null;
  let shortcutErrors: { screenshot?: string | null; record?: string | null } = {};
  let lastError: string | null = null;
  let registeredIpc: PcAppIpcMainLike | null = null;
  let overlay: CaptureOverlayControllerLike | null = null;
  const activeStreams = new Map<string, ActiveRecordingStream>();
  const pendingDeliveries = new Map<string, {
    timer: ReturnType<typeof setTimeout>;
    resolve: (ack: PcCaptureDeliveryAck) => void;
  }>();

  function loadConfigFromDisk(): PcScreenCaptureConfig {
    try {
      if (!existsSync(configPath)) return createDefaultPcScreenCaptureConfig();
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      const res = normalizePcScreenCaptureConfig(parsed);
      return res.ok ? res.config : createDefaultPcScreenCaptureConfig();
    } catch {
      return createDefaultPcScreenCaptureConfig();
    }
  }

  function saveConfigAtomic(cfg: PcScreenCaptureConfig): void {
    mkdirSync(deps.userDataDir, { recursive: true });
    const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(cfg, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, configPath);
  }

  function ensureCapturesDir(): void {
    mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
  }

  function safeDeleteFile(filePath: string): void {
    const resolved = path.resolve(filePath);
    const dirResolved = path.resolve(capturesDir);
    if (!resolved.startsWith(`${dirResolved}${path.sep}`)) return;
    try {
      if (existsSync(resolved)) unlinkSync(resolved);
    } catch {
      // Ignore cleanup failures.
    }
  }

  function cleanupAllTempCaptures(): void {
    for (const [id, stream] of activeStreams) {
      try {
        closeSync(stream.fd);
      } catch {
        // ignore
      }
      safeDeleteFile(stream.filePath);
      activeStreams.delete(id);
    }
    try {
      if (!existsSync(capturesDir)) return;
      for (const entry of readdirSync(capturesDir)) {
        if (entry.startsWith('capture-')) {
          safeDeleteFile(path.join(capturesDir, entry));
        }
      }
    } catch {
      // ignore
    }
  }

  function checkPermission(): PcCapturePermissionStatus {
    if (platform !== 'darwin') return 'granted';
    if (deps.getScreenPermissionStatus) {
      return deps.getScreenPermissionStatus();
    }
    return 'unknown';
  }

  async function openPermissionSettings(): Promise<void> {
    if (platform === 'darwin' && deps.openExternalUrl) {
      await deps.openExternalUrl(MAC_SCREEN_CAPTURE_SETTINGS_URL);
    }
  }

  function buildSnapshot(): PcScreenCaptureState {
    return {
      config: { ...currentConfig },
      platform,
      permissionStatus: checkPermission(),
      screenshotShortcutRegistered: Boolean(registeredScreenshotAccel),
      recordShortcutRegistered: Boolean(registeredRecordAccel),
      shortcutErrors: { ...shortcutErrors },
      capabilities: { ...cachedCapabilities },
      sessionCount: targetSessions.length,
      recordingActive: overlay?.isRecordingActive() ?? false,
      overlayOpen: overlay?.isOverlayOpen() ?? false,
      lastError,
    };
  }

  function emitChanged(): void {
    deps.sendToRenderer?.(PC_APP_SCREEN_CAPTURE_CHANNELS.changed, buildSnapshot());
  }

  function unregisterShortcuts(): void {
    const gs = deps.globalShortcut;
    if (gs) {
      if (registeredScreenshotAccel) {
        try {
          gs.unregister(registeredScreenshotAccel);
        } catch {
          // ignore
        }
      }
      if (registeredRecordAccel) {
        try {
          gs.unregister(registeredRecordAccel);
        } catch {
          // ignore
        }
      }
    }
    registeredScreenshotAccel = null;
    registeredRecordAccel = null;
    shortcutErrors = {};
  }

  function registerShortcuts(): void {
    unregisterShortcuts();
    if (!currentConfig.enabled) return;
    const gs = deps.globalShortcut;
    if (!gs) return;

    if (currentConfig.screenshotShortcut) {
      try {
        const ok = gs.register(currentConfig.screenshotShortcut, () => {
          void startScreenshot();
        });
        if (ok) {
          registeredScreenshotAccel = currentConfig.screenshotShortcut;
        } else {
          shortcutErrors.screenshot = 'shortcut_conflict';
          logFn('warn', `[screen-capture] screenshot shortcut conflict: ${currentConfig.screenshotShortcut}`);
        }
      } catch (err) {
        shortcutErrors.screenshot = err instanceof Error ? err.message : 'shortcut_register_failed';
      }
    }

    if (currentConfig.recordShortcut) {
      try {
        const ok = gs.register(currentConfig.recordShortcut, () => {
          if (overlay?.isRecordingActive()) {
            void stopRecording();
          } else {
            void startRecording();
          }
        });
        if (ok) {
          registeredRecordAccel = currentConfig.recordShortcut;
        } else {
          shortcutErrors.record = 'shortcut_conflict';
          logFn('warn', `[screen-capture] record shortcut conflict: ${currentConfig.recordShortcut}`);
        }
      } catch (err) {
        shortcutErrors.record = err instanceof Error ? err.message : 'shortcut_register_failed';
      }
    }
  }

  const hostApi: CaptureOverlayHostApi = {
    getConfig: () => ({ ...currentConfig }),
    getTargetSessions: () => targetSessions.map((s) => ({ ...s })),
    getCapabilities: async () => {
      cachedCapabilities = await ocrEngine.probeCapabilities(currentConfig);
      return cachedCapabilities;
    },
    recognizePng: (pngBase64, opts) => ocrEngine.recognizePng(pngBase64, opts),
    translateText: (text, targetLang) => ocrEngine.translateText(text, currentConfig, { targetLang }),
    deliverCapture,
    copyPng: (pngBase64) => {
      try {
        const clean = pngBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/u, '').trim();
        const buf = Buffer.from(clean, 'base64');
        if (!buf.byteLength || buf.byteLength > PC_SCREEN_CAPTURE_LIMITS.maxImageBytes) {
          return { ok: false, error: 'invalid_image_size' };
        }
        deps.copyPngBufferToClipboard?.(buf);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'copy_failed' };
      }
    },
    copyText: (text) => {
      try {
        deps.copyTextToClipboard?.(text);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'copy_failed' };
      }
    },
    saveCaptureFileTo: (srcFilePath, destFilePath) => {
      const resolvedSrc = path.resolve(srcFilePath);
      const dirResolved = path.resolve(capturesDir);
      if (!resolvedSrc.startsWith(`${dirResolved}${path.sep}`)) {
        return { ok: false, error: 'invalid_capture_path' };
      }
      if (!existsSync(resolvedSrc)) {
        return { ok: false, error: 'capture_file_missing' };
      }
      try {
        copyFileSync(resolvedSrc, destFilePath);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'save_failed' };
      }
    },
    saveBufferWithDialog: async () => ({ ok: false, error: 'save_dialog_unwired' }),
    openRecordingStream: (ext) => {
      try {
        ensureCapturesDir();
        const safeExt = ext === 'mp4' ? 'mp4' : 'webm';
        const streamId = randomUUID();
        const filePath = path.join(capturesDir, `capture-${streamId}.${safeExt}`);
        const fd = openSync(filePath, 'w', 0o600);
        activeStreams.set(streamId, { streamId, filePath, fd, bytesWritten: 0 });
        return { ok: true, streamId, filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'stream_open_failed' };
      }
    },
    appendRecordingChunk: (streamId, chunk) => {
      const stream = activeStreams.get(streamId);
      if (!stream) return { ok: false, bytesWritten: 0, error: 'stream_not_found' };
      const buf = Buffer.from(chunk);
      if (stream.bytesWritten + buf.byteLength > PC_SCREEN_CAPTURE_LIMITS.maxVideoBytes) {
        return { ok: false, bytesWritten: stream.bytesWritten, error: 'video_too_large' };
      }
      try {
        writeSync(stream.fd, buf);
        stream.bytesWritten += buf.byteLength;
        return { ok: true, bytesWritten: stream.bytesWritten };
      } catch (err) {
        return { ok: false, bytesWritten: stream.bytesWritten, error: err instanceof Error ? err.message : 'chunk_write_failed' };
      }
    },
    finishRecordingStream: (streamId) => {
      const stream = activeStreams.get(streamId);
      if (!stream) return { ok: false, error: 'stream_not_found' };
      activeStreams.delete(streamId);
      try {
        closeSync(stream.fd);
      } catch {
        // ignore
      }
      return { ok: true, filePath: stream.filePath, bytesWritten: stream.bytesWritten };
    },
    abortRecordingStream: (streamId) => {
      const stream = activeStreams.get(streamId);
      if (!stream) return;
      activeStreams.delete(streamId);
      try {
        closeSync(stream.fd);
      } catch {
        // ignore
      }
      safeDeleteFile(stream.filePath);
    },
    onOverlayStateChanged: () => {
      emitChanged();
    },
  };

  function ensureOverlay(): CaptureOverlayControllerLike | null {
    if (overlay) return overlay;
    if (!deps.overlayFactory) return null;
    overlay = deps.overlayFactory(hostApi);
    return overlay;
  }

  async function deliverCapture(
    req: Omit<PcCaptureDeliveryRequest, 'requestId'>,
  ): Promise<PcCaptureDeliveryAck> {
    if (req.kind === 'video' && req.filePath) {
      const resolved = path.resolve(req.filePath);
      const dirResolved = path.resolve(capturesDir);
      if (!resolved.startsWith(`${dirResolved}${path.sep}`)) {
        return { requestId: '', ok: false, error: 'invalid_capture_path' };
      }
      if (!existsSync(resolved)) {
        return { requestId: '', ok: false, error: 'capture_file_missing' };
      }
      const size = statSync(resolved).size;
      if (size > PC_SCREEN_CAPTURE_LIMITS.maxVideoBytes) {
        return { requestId: '', ok: false, error: 'video_too_large' };
      }
    }
    if (req.kind === 'image' && req.bytesBase64) {
      const approxBytes = Math.ceil((req.bytesBase64.length * 3) / 4);
      if (approxBytes > PC_SCREEN_CAPTURE_LIMITS.maxImageBytes) {
        return { requestId: '', ok: false, error: 'image_too_large' };
      }
    }
    if (req.kind === 'text' && req.text) {
      if (Buffer.byteLength(req.text, 'utf8') > PC_SCREEN_CAPTURE_LIMITS.maxTextBytes) {
        return { requestId: '', ok: false, error: 'text_too_large' };
      }
    }

    const requestId = randomUUID();
    const payload: PcCaptureDeliveryRequest = {
      ...req,
      caption: req.caption ? req.caption.slice(0, PC_SCREEN_CAPTURE_LIMITS.maxCaptionLen) : undefined,
      requestId,
    };

    const ack = await new Promise<PcCaptureDeliveryAck>((resolve) => {
      const timer = setTimeout(() => {
        pendingDeliveries.delete(requestId);
        resolve({ requestId, ok: false, error: 'delivery_ack_timeout' });
      }, PC_SCREEN_CAPTURE_LIMITS.deliveryAckTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pendingDeliveries.set(requestId, { timer, resolve });
      if (deps.sendToRenderer) {
        deps.sendToRenderer(PC_APP_SCREEN_CAPTURE_CHANNELS.deliverCapture, payload);
      } else {
        clearTimeout(timer);
        pendingDeliveries.delete(requestId);
        resolve({ requestId, ok: false, error: 'renderer_unavailable' });
      }
    });

    if (ack.ok && req.focusMainWindow !== false) {
      void deps.focusMainWindow?.();
    } else if (!ack.ok) {
      // Fallback to clipboard so user never loses captured content.
      if (req.kind === 'text' && req.text) {
        deps.copyTextToClipboard?.(req.text);
      } else if (req.kind === 'image' && req.bytesBase64) {
        try {
          deps.copyPngBufferToClipboard?.(Buffer.from(req.bytesBase64, 'base64'));
        } catch {
          // ignore
        }
      }
      deps.showNotification?.('IM.codes', ack.error || 'Capture delivery failed');
    }
    return ack;
  }

  function handleDeliveryAck(ack: PcCaptureDeliveryAck): void {
    const id = typeof ack?.requestId === 'string' ? ack.requestId : '';
    const pending = pendingDeliveries.get(id);
    if (!pending) return;
    pendingDeliveries.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(ack);
  }

  async function startScreenshot(): Promise<PcScreenCaptureCommandResult> {
    if (checkPermission() === 'denied') {
      lastError = 'screen_permission_denied';
      emitChanged();
      return { ok: false, error: 'screen_permission_denied', state: buildSnapshot() };
    }
    const ctrl = ensureOverlay();
    if (!ctrl) {
      lastError = 'overlay_unavailable';
      emitChanged();
      return { ok: false, error: 'overlay_unavailable', state: buildSnapshot() };
    }
    try {
      await ctrl.openScreenshotOverlay();
      lastError = null;
      emitChanged();
      return { ok: true, state: buildSnapshot() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'screenshot_failed';
      lastError = msg;
      emitChanged();
      return { ok: false, error: msg, state: buildSnapshot() };
    }
  }

  async function startRecording(): Promise<PcScreenCaptureCommandResult> {
    if (checkPermission() === 'denied') {
      lastError = 'screen_permission_denied';
      emitChanged();
      return { ok: false, error: 'screen_permission_denied', state: buildSnapshot() };
    }
    const ctrl = ensureOverlay();
    if (!ctrl) {
      lastError = 'overlay_unavailable';
      emitChanged();
      return { ok: false, error: 'overlay_unavailable', state: buildSnapshot() };
    }
    try {
      await ctrl.openRecordingOverlay();
      lastError = null;
      emitChanged();
      return { ok: true, state: buildSnapshot() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'record_failed';
      lastError = msg;
      emitChanged();
      return { ok: false, error: msg, state: buildSnapshot() };
    }
  }

  async function stopRecording(): Promise<PcScreenCaptureCommandResult> {
    overlay?.stopActiveRecording();
    emitChanged();
    return { ok: true, state: buildSnapshot() };
  }

  async function updateConfig(rawConfig: unknown): Promise<PcScreenCaptureCommandResult> {
    const normalized = normalizePcScreenCaptureConfig(rawConfig, currentConfig);
    if (!normalized.ok) {
      return { ok: false, error: normalized.error, state: buildSnapshot() };
    }
    currentConfig = normalized.config;
    try {
      saveConfigAtomic(currentConfig);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'save_failed', state: buildSnapshot() };
    }
    registerShortcuts();
    cachedCapabilities = await ocrEngine.probeCapabilities(currentConfig);
    lastError = null;
    emitChanged();
    return { ok: true, state: buildSnapshot() };
  }

  const getState = async (): Promise<PcScreenCaptureState> => {
    cachedCapabilities = await ocrEngine.probeCapabilities(currentConfig);
    return buildSnapshot();
  };

  const syncTargetSessions = (sessions: unknown): PcCaptureTargetSession[] => {
    targetSessions = sanitizeTargetSessions(sessions);
    emitChanged();
    return targetSessions;
  };

  const getCapabilities = async (): Promise<PcCaptureTranslateCapabilities> => {
    cachedCapabilities = await ocrEngine.probeCapabilities(currentConfig);
    return cachedCapabilities;
  };

  const assertTrusted = (event: PcAppIpcInvokeEventLike): void => {
    if (!deps.isTrustedSender(event)) {
      throw new Error('untrusted_screen_capture_ipc_sender');
    }
  };

  const IPC_CHANNELS = [
    PC_APP_SCREEN_CAPTURE_CHANNELS.getState,
    PC_APP_SCREEN_CAPTURE_CHANNELS.updateConfig,
    PC_APP_SCREEN_CAPTURE_CHANNELS.startScreenshot,
    PC_APP_SCREEN_CAPTURE_CHANNELS.startRecording,
    PC_APP_SCREEN_CAPTURE_CHANNELS.stopRecording,
    PC_APP_SCREEN_CAPTURE_CHANNELS.checkPermission,
    PC_APP_SCREEN_CAPTURE_CHANNELS.openPermissionSettings,
    PC_APP_SCREEN_CAPTURE_CHANNELS.syncTargetSessions,
    PC_APP_SCREEN_CAPTURE_CHANNELS.getCapabilities,
    PC_APP_SCREEN_CAPTURE_CHANNELS.ackDelivery,
  ] as const;

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (registeredIpc && registeredIpc !== ipcMain) {
      unregisterIpc(registeredIpc);
    }
    for (const ch of IPC_CHANNELS) {
      ipcMain.removeHandler?.(ch);
    }
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.getState, async (event) => {
      assertTrusted(event);
      return getState();
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.updateConfig, async (event, cfg) => {
      assertTrusted(event);
      return updateConfig(cfg);
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.startScreenshot, async (event) => {
      assertTrusted(event);
      return startScreenshot();
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.startRecording, async (event) => {
      assertTrusted(event);
      return startRecording();
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.stopRecording, async (event) => {
      assertTrusted(event);
      return stopRecording();
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.checkPermission, async (event) => {
      assertTrusted(event);
      return checkPermission();
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.openPermissionSettings, async (event) => {
      assertTrusted(event);
      await openPermissionSettings();
      return { ok: true };
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.syncTargetSessions, async (event, sessions) => {
      assertTrusted(event);
      return { ok: true, count: syncTargetSessions(sessions).length };
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.getCapabilities, async (event) => {
      assertTrusted(event);
      return getCapabilities();
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.ackDelivery, async (event, ack) => {
      assertTrusted(event);
      handleDeliveryAck(ack as PcCaptureDeliveryAck);
      return { ok: true };
    });
    registeredIpc = ipcMain;
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    for (const ch of IPC_CHANNELS) {
      ipcMain.removeHandler?.(ch);
    }
    if (registeredIpc === ipcMain) registeredIpc = null;
  };

  const start = (): void => {
    registerShortcuts();
  };

  const stop = (): void => {
    unregisterShortcuts();
    overlay?.close();
    for (const [, p] of pendingDeliveries) {
      clearTimeout(p.timer);
      p.resolve({ requestId: '', ok: false, error: 'controller_stopped' });
    }
    pendingDeliveries.clear();
  };

  const dispose = (): void => {
    stop();
    ocrEngine.dispose();
    cleanupAllTempCaptures();
  };

  return {
    start,
    stop,
    dispose,
    getState,
    updateConfig,
    startScreenshot,
    startRecording,
    stopRecording,
    checkPermission,
    openPermissionSettings,
    syncTargetSessions,
    getCapabilities,
    deliverCapture,
    handleDeliveryAck,
    registerIpc,
    unregisterIpc,
  };
}
