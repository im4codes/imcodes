import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import {
  PC_APP_SCREEN_CAPTURE_CHANNELS,
  PC_SCREEN_CAPTURE_LIMITS,
  createDefaultPcScreenCaptureConfig,
  getCaptureTargetKey,
  normalizePcScreenCaptureConfig,
  sanitizeTargetSessions,
  type PcCaptureCapabilitiesQuery,
  type PcCaptureDeliveryAck,
  type PcCaptureDeliveryProgress,
  type PcCaptureDeliveryRequest,
  type PcCapturePermissionStatus,
  type PcCaptureReadDeliveryFileRequest,
  type PcCaptureReadDeliveryFileResult,
  type PcCaptureTargetScope,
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
const SCREEN_PERMISSION_REGISTRATION_TIMEOUT_MS = 2_000;

export interface GlobalShortcutLike {
  register: (accelerator: string, callback: () => void) => boolean;
  unregister: (accelerator: string) => void;
  isRegistered?: (accelerator: string) => boolean;
}

export interface CaptureOverlayControllerLike {
  openScreenshotOverlay: () => Promise<void>;
  openRecordingOverlay: () => Promise<void>;
  stopActiveRecording: () => boolean;
  pauseActiveRecording?: () => boolean;
  resumeActiveRecording?: () => boolean;
  togglePauseActiveRecording?: () => boolean;
  abortActiveRecording?: () => boolean;
  isRecordingActive: () => boolean;
  isRecordingPaused?: () => boolean;
  isOverlayOpen: () => boolean;
  close: () => void;
}

export interface ScreenCaptureCopyResult {
  ok: boolean;
  error?: string;
}

export interface ScreenCaptureControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  userDataDir: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string | null;
  getActiveScope?: () => PcCaptureTargetScope | null;
  sendToRenderer?: (channel: string, payload: unknown) => void;
  globalShortcut?: GlobalShortcutLike | null;
  getScreenPermissionStatus?: () => PcCapturePermissionStatus;
  requestScreenPermissionRegistration?: () => Promise<void>;
  openExternalUrl?: (url: string) => Promise<void> | void;
  copyTextToClipboard?: (text: string) => Promise<void> | void;
  copyPngBufferToClipboard?: (buf: Buffer) => Promise<void> | void;
  copyVideoFileToClipboard?: (filePath: string) => Promise<ScreenCaptureCopyResult> | ScreenCaptureCopyResult;
  showNotification?: (title: string, body: string) => void;
  focusMainWindow?: () => Promise<void> | void;
  onRecordingStateChanged?: () => void;
  ocrEngine?: ScreenOcrTranslateEngine;
  overlayFactory?: (host: CaptureOverlayHostApi) => CaptureOverlayControllerLike;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface CaptureOverlayHostApi {
  getConfig: () => PcScreenCaptureConfig;
  getTargetSessions: () => PcCaptureTargetSession[];
  getCapabilities: (query?: PcCaptureCapabilitiesQuery) => Promise<PcCaptureTranslateCapabilities>;
  recognizePng: ScreenOcrTranslateEngine['recognizePng'];
  translateText: (text: string, targetLang?: string) => ReturnType<ScreenOcrTranslateEngine['translateText']>;
  deliverCapture: (req: Omit<PcCaptureDeliveryRequest, 'requestId'>) => Promise<PcCaptureDeliveryAck>;
  copyPng: (pngBase64: string) => Promise<ScreenCaptureCopyResult>;
  copyText: (text: string) => Promise<ScreenCaptureCopyResult>;
  copyVideo: (filePath: string) => Promise<ScreenCaptureCopyResult>;
  saveCaptureFileTo: (srcFilePath: string, destFilePath: string) => { ok: boolean; error?: string };
  saveBufferWithDialog: (opts: { data?: Buffer; filePath?: string; defaultName: string; mimeType: string }) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
  openRecordingStream: (ext: 'mp4' | 'webm') => { ok: true; streamId: string; filePath: string } | { ok: false; error: string };
  appendRecordingChunk: (streamId: string, chunk: Uint8Array) => { ok: boolean; bytesWritten: number; error?: string };
  finishRecordingStream: (streamId: string) => { ok: boolean; filePath?: string; bytesWritten?: number; error?: string };
  abortRecordingStream: (streamId: string) => void;
  releaseTempCapture: (filePath: string) => void;
  onOverlayStateChanged: () => void;
}

export interface ScreenCaptureController {
  start: () => void;
  stop: () => void;
  disposeSync: () => void;
  dispose: () => void;
  onActiveScopeChanged: (reason?: string) => void;
  onPrimaryAccountBound?: (accountUserId: string) => void;
  getState: () => Promise<PcScreenCaptureState>;
  updateConfig: (rawConfig: unknown) => Promise<PcScreenCaptureCommandResult>;
  startScreenshot: () => Promise<PcScreenCaptureCommandResult>;
  startRecording: () => Promise<PcScreenCaptureCommandResult>;
  stopRecording: () => Promise<PcScreenCaptureCommandResult>;
  togglePauseRecording: () => Promise<PcScreenCaptureCommandResult>;
  abortRecording: () => Promise<PcScreenCaptureCommandResult>;
  isRecordingActive: () => boolean;
  isRecordingPaused: () => boolean;
  checkPermission: () => PcCapturePermissionStatus;
  openPermissionSettings: () => Promise<void>;
  syncTargetSessions: (sessions: unknown) => PcCaptureTargetSession[];
  getCapabilities: (query?: PcCaptureCapabilitiesQuery) => Promise<PcCaptureTranslateCapabilities>;
  deliverCapture: (req: Omit<PcCaptureDeliveryRequest, 'requestId'>) => Promise<PcCaptureDeliveryAck>;
  readDeliveryFile: (req: PcCaptureReadDeliveryFileRequest) => PcCaptureReadDeliveryFileResult;
  handleDeliveryProgress: (progress: PcCaptureDeliveryProgress) => void;
  handleDeliveryAck: (ack: PcCaptureDeliveryAck) => void;
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
}

interface ActiveRecordingStream {
  streamId: string;
  filePath: string;
  fd: number;
  bytesWritten: number;
  failed: boolean;
}

interface TempCaptureEntry {
  filePath: string;
  active: boolean;
  preview: boolean;
  clipboardRetained: boolean;
  deliveryRefs: number;
  recordingCompleted: boolean;
  dev?: number;
  ino?: number;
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

function writeAllSync(fd: number, buf: Buffer): number {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error('short_write');
    }
    offset += written;
  }
  return offset;
}

function scopesEqual(a: PcCaptureTargetScope | null, b: PcCaptureTargetScope | null): boolean {
  if (!a || !b) return false;
  return (
    a.origin === b.origin
    && (a.accountUserId ?? null) === (b.accountUserId ?? null)
    && a.rendererEpoch === b.rendererEpoch
  );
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
  let targetSessionsScope: PcCaptureTargetScope | null = null;
  let cachedCapabilities: PcCaptureTranslateCapabilities = emptyCapabilities();
  let registeredScreenshotAccel: string | null = null;
  let registeredRecordAccel: string | null = null;
  let shortcutErrors: { screenshot?: string | null; record?: string | null } = {};
  let lastError: string | null = null;
  let registeredIpc: PcAppIpcMainLike | null = null;
  let overlay: CaptureOverlayControllerLike | null = null;
  let lastRecordingActive = false;
  let lastRecordingPaused = false;
  let clipboardRetainedPath: string | null = null;
  let scopeGeneration = 0;
  let rawRegistrationInFlight: Promise<void> | null = null;

  const activeStreams = new Map<string, ActiveRecordingStream>();
  const tempCaptures = new Map<string, TempCaptureEntry>();
  const pendingDeliveries = new Map<string, {
    timer: ReturnType<typeof setTimeout>;
    startedAt: number;
    scopeGen: number;
    scope: PcCaptureTargetScope | null;
    videoPath?: string;
    videoFd?: number;
    videoSize?: number;
    resolve: (ack: PcCaptureDeliveryAck) => void;
  }>();

  function closePendingVideoFd(pending: { videoFd?: number }): void {
    if (pending.videoFd === undefined) return;
    const fd = pending.videoFd;
    pending.videoFd = undefined;
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }

  function getCurrentScope(): PcCaptureTargetScope | null {
    return deps.getActiveScope ? deps.getActiveScope() : null;
  }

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

  function isPathInsideCapturesDir(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    const dirResolved = path.resolve(capturesDir);
    return resolved.startsWith(`${dirResolved}${path.sep}`);
  }

  function safeDeleteFile(filePath: string): void {
    if (!isPathInsideCapturesDir(filePath)) return;
    const resolved = path.resolve(filePath);
    try {
      if (existsSync(resolved)) unlinkSync(resolved);
    } catch {
      // Ignore cleanup failures.
    }
  }

  function ensureTempEntry(filePath: string): TempCaptureEntry {
    const resolved = path.resolve(filePath);
    let entry = tempCaptures.get(resolved);
    if (!entry) {
      entry = {
        filePath: resolved,
        active: false,
        preview: false,
        clipboardRetained: false,
        deliveryRefs: 0,
        recordingCompleted: false,
      };
      tempCaptures.set(resolved, entry);
    }
    return entry;
  }

  function maybeUnlinkTempEntry(filePath: string): void {
    const resolved = path.resolve(filePath);
    const entry = tempCaptures.get(resolved);
    if (!entry) return;
    if (!entry.active && !entry.preview && !entry.clipboardRetained && entry.deliveryRefs <= 0) {
      tempCaptures.delete(resolved);
      safeDeleteFile(resolved);
    }
  }

  function cleanupAllTempCapturesSync(): void {
    for (const [id, stream] of activeStreams) {
      try {
        closeSync(stream.fd);
      } catch {
        // ignore
      }
      safeDeleteFile(stream.filePath);
      activeStreams.delete(id);
    }
    for (const entry of tempCaptures.values()) {
      safeDeleteFile(entry.filePath);
    }
    tempCaptures.clear();
    clipboardRetainedPath = null;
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

  function triggerMacScreenPermissionRegistration(): Promise<void> {
    if (platform !== 'darwin' || !deps.requestScreenPermissionRegistration) {
      return Promise.resolve();
    }
    if (!rawRegistrationInFlight) {
      let rawResult: Promise<void>;
      try {
        rawResult = Promise.resolve(deps.requestScreenPermissionRegistration());
      } catch (err) {
        rawResult = Promise.reject(err);
      }
      let probe!: Promise<void>;
      probe = rawResult
        .catch(() => {
          // Expected when macOS denies initial probe; the call registers the app in TCC.
        })
        .finally(() => {
          if (rawRegistrationInFlight === probe) {
            rawRegistrationInFlight = null;
          }
        });
      rawRegistrationInFlight = probe;
    }
    const activeProbe = rawRegistrationInFlight;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SCREEN_PERMISSION_REGISTRATION_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    return Promise.race([activeProbe, timeout]).finally(() => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    });
  }

  function isCaptureCommandStale(
    genAtStart: number,
    scopeAtStart: PcCaptureTargetScope | null,
  ): boolean {
    if (genAtStart !== scopeGeneration) return true;
    if (!deps.getActiveScope) return false;
    const currentScope = getCurrentScope();
    if (scopeAtStart === null && currentScope === null) return false;
    return !scopesEqual(scopeAtStart, currentScope);
  }

  async function ensureMacScreenPermission(): Promise<boolean> {
    if (platform !== 'darwin') return true;
    if (checkPermission() === 'granted') return true;
    await triggerMacScreenPermissionRegistration();
    return checkPermission() === 'granted';
  }

  async function openPermissionSettings(): Promise<void> {
    if (platform !== 'darwin') return;
    const genAtStart = scopeGeneration;
    const scopeAtStart = getCurrentScope();
    if (checkPermission() !== 'granted') {
      await triggerMacScreenPermissionRegistration();
      if (isCaptureCommandStale(genAtStart, scopeAtStart)) return;
      emitChanged();
    }
    if (isCaptureCommandStale(genAtStart, scopeAtStart)) return;
    if (deps.openExternalUrl) {
      await deps.openExternalUrl(MAC_SCREEN_CAPTURE_SETTINGS_URL);
    }
  }

  function getScopedTargetSessions(): PcCaptureTargetSession[] {
    if (!deps.getActiveScope) return targetSessions.map((s) => ({ ...s }));
    const cur = getCurrentScope();
    if (!cur || !scopesEqual(cur, targetSessionsScope)) {
      return [];
    }
    return targetSessions.map((s) => ({ ...s }));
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
      sessionCount: getScopedTargetSessions().length,
      recordingActive: overlay?.isRecordingActive() ?? false,
      overlayOpen: overlay?.isOverlayOpen() ?? false,
      lastError,
    };
  }

  function emitChanged(): void {
    const snap = buildSnapshot();
    const recPaused = overlay?.isRecordingPaused?.() ?? false;
    if (snap.recordingActive !== lastRecordingActive || recPaused !== lastRecordingPaused) {
      lastRecordingActive = snap.recordingActive;
      lastRecordingPaused = recPaused;
      deps.onRecordingStateChanged?.();
    }
    deps.sendToRenderer?.(PC_APP_SCREEN_CAPTURE_CHANNELS.changed, snap);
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

  function rejectPendingDeliveries(error: string): void {
    for (const [id, pending] of pendingDeliveries) {
      clearTimeout(pending.timer);
      pendingDeliveries.delete(id);
      closePendingVideoFd(pending);
      if (pending.videoPath) {
        const entry = tempCaptures.get(path.resolve(pending.videoPath));
        if (entry) {
          entry.deliveryRefs = Math.max(0, entry.deliveryRefs - 1);
          maybeUnlinkTempEntry(entry.filePath);
        }
      }
      pending.resolve({ requestId: id, ok: false, error });
    }
  }

  function isExternalCaptureTarget(session: PcCaptureTargetSession, primaryOrigin: string): boolean {
    if (!session.relayOrigin) return false;
    try {
      return new URL(session.relayOrigin).origin !== new URL(primaryOrigin).origin;
    } catch {
      return true;
    }
  }

  function onPrimaryAccountBound(accountUserId: string): void {
    const normalizedUserId = typeof accountUserId === 'string' ? accountUserId.trim() : '';
    const curScope = getCurrentScope();
    if (
      !normalizedUserId
      || !curScope
      || !targetSessionsScope
      || targetSessionsScope.origin !== curScope.origin
      || targetSessionsScope.rendererEpoch !== curScope.rendererEpoch
      || targetSessionsScope.accountUserId !== null
    ) {
      onActiveScopeChanged('account_changed');
      return;
    }
    const hasConflict = targetSessions.some((session) => (
      !isExternalCaptureTarget(session, curScope.origin)
      && typeof session.accountUserId === 'string'
      && session.accountUserId.trim() !== ''
      && session.accountUserId.trim() !== normalizedUserId
    ));
    if (hasConflict) {
      onActiveScopeChanged('account_changed');
      return;
    }
    scopeGeneration += 1;
    rejectPendingDeliveries('scope_changed');
    targetSessions = targetSessions.map((session) => {
      if (isExternalCaptureTarget(session, curScope.origin) || session.accountUserId != null) {
        return session;
      }
      return { ...session, accountUserId: normalizedUserId };
    });
    targetSessionsScope = { ...curScope, accountUserId: normalizedUserId };
    emitChanged();
  }

  function onActiveScopeChanged(reason = 'scope_changed'): void {
    scopeGeneration += 1;
    targetSessions = [];
    targetSessionsScope = null;
    rejectPendingDeliveries(reason === 'disposed' ? 'controller_stopped' : 'scope_changed');
    overlay?.close();
    emitChanged();
  }

  const hostApi: CaptureOverlayHostApi = {
    getConfig: () => ({ ...currentConfig }),
    getTargetSessions: () => getScopedTargetSessions(),
    getCapabilities: async (query) => {
      cachedCapabilities = await ocrEngine.probeCapabilities(currentConfig, query);
      return cachedCapabilities;
    },
    recognizePng: (pngBase64, opts) => ocrEngine.recognizePng(pngBase64, opts),
    translateText: (text, targetLang) => ocrEngine.translateText(text, currentConfig, { targetLang }),
    deliverCapture,
    copyPng: async (pngBase64) => {
      try {
        const clean = pngBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/u, '').trim();
        const buf = Buffer.from(clean, 'base64');
        if (!buf.byteLength || buf.byteLength > PC_SCREEN_CAPTURE_LIMITS.maxImageBytes) {
          return { ok: false, error: 'invalid_image_size' };
        }
        if (!deps.copyPngBufferToClipboard) {
          return { ok: false, error: 'clipboard_unavailable' };
        }
        await deps.copyPngBufferToClipboard(buf);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'copy_failed' };
      }
    },
    copyText: async (text) => {
      try {
        if (!deps.copyTextToClipboard) {
          return { ok: false, error: 'clipboard_unavailable' };
        }
        await deps.copyTextToClipboard(text);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'copy_failed' };
      }
    },
    copyVideo: async (filePath) => {
      if (!isPathInsideCapturesDir(filePath)) {
        return { ok: false, error: 'invalid_capture_path' };
      }
      const resolved = path.resolve(filePath);
      if (!existsSync(resolved)) {
        return { ok: false, error: 'capture_file_missing' };
      }
      if (!deps.copyVideoFileToClipboard) {
        return { ok: false, error: 'copy_video_unsupported' };
      }
      try {
        const res = await deps.copyVideoFileToClipboard(resolved);
        if (!res.ok) return res;
        // Retain the copied recording file until replaced by a newer copy or app exit.
        if (clipboardRetainedPath && clipboardRetainedPath !== resolved) {
          const prev = tempCaptures.get(clipboardRetainedPath);
          if (prev) {
            prev.clipboardRetained = false;
            maybeUnlinkTempEntry(prev.filePath);
          }
        }
        const entry = ensureTempEntry(resolved);
        entry.clipboardRetained = true;
        clipboardRetainedPath = resolved;
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'copy_failed' };
      }
    },
    saveCaptureFileTo: (srcFilePath, destFilePath) => {
      if (!isPathInsideCapturesDir(srcFilePath)) {
        return { ok: false, error: 'invalid_capture_path' };
      }
      const resolvedSrc = path.resolve(srcFilePath);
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
        const filePath = path.resolve(capturesDir, `capture-${streamId}.${safeExt}`);
        const fd = openSync(filePath, 'w', 0o600);
        activeStreams.set(streamId, { streamId, filePath, fd, bytesWritten: 0, failed: false });
        const entry = ensureTempEntry(filePath);
        entry.active = true;
        return { ok: true, streamId, filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'stream_open_failed' };
      }
    },
    appendRecordingChunk: (streamId, chunk) => {
      const stream = activeStreams.get(streamId);
      if (!stream) return { ok: false, bytesWritten: 0, error: 'stream_not_found' };
      if (stream.failed) return { ok: false, bytesWritten: stream.bytesWritten, error: 'stream_failed' };
      const buf = Buffer.from(chunk);
      // Enforce only the generous local disk safety limit while recording so files larger than
      // the AI delivery limit remain complete and playable/savable locally.
      if (stream.bytesWritten + buf.byteLength > PC_SCREEN_CAPTURE_LIMITS.maxLocalRecordBytes) {
        stream.failed = true;
        return { ok: false, bytesWritten: stream.bytesWritten, error: 'record_size_limit' };
      }
      try {
        stream.bytesWritten += writeAllSync(stream.fd, buf);
        return { ok: true, bytesWritten: stream.bytesWritten };
      } catch (err) {
        stream.failed = true;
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
      const entry = ensureTempEntry(stream.filePath);
      entry.active = false;
      if (stream.failed) {
        maybeUnlinkTempEntry(stream.filePath);
        return { ok: false, error: 'chunk_write_failed' };
      }
      try {
        const ls = lstatSync(stream.filePath);
        if (!ls.isFile() || ls.isSymbolicLink()) {
          maybeUnlinkTempEntry(stream.filePath);
          return { ok: false, error: 'invalid_capture_file' };
        }
        const realDir = realpathSync(capturesDir);
        const realFile = realpathSync(stream.filePath);
        if (!realFile.startsWith(`${realDir}${path.sep}`)) {
          maybeUnlinkTempEntry(stream.filePath);
          return { ok: false, error: 'invalid_capture_path' };
        }
        entry.recordingCompleted = true;
        entry.dev = ls.dev;
        entry.ino = ls.ino;
      } catch {
        maybeUnlinkTempEntry(stream.filePath);
        return { ok: false, error: 'invalid_capture_file' };
      }
      entry.preview = true;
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
      const entry = tempCaptures.get(path.resolve(stream.filePath));
      if (entry) {
        entry.active = false;
        entry.preview = false;
        maybeUnlinkTempEntry(entry.filePath);
      } else {
        safeDeleteFile(stream.filePath);
      }
    },
    releaseTempCapture: (filePath) => {
      if (!isPathInsideCapturesDir(filePath)) return;
      const entry = tempCaptures.get(path.resolve(filePath));
      if (!entry) return;
      entry.preview = false;
      maybeUnlinkTempEntry(entry.filePath);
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
    const scopeAtStart = getCurrentScope();
    const genAtStart = scopeGeneration;

    if (deps.getActiveScope) {
      if (!scopeAtStart || !scopesEqual(scopeAtStart, targetSessionsScope)) {
        return { requestId: '', ok: false, error: 'scope_changed' };
      }
      const reqKey = getCaptureTargetKey(req.target);
      const match = targetSessions.find((s) => getCaptureTargetKey(s) === reqKey);
      if (!match) {
        return { requestId: '', ok: false, error: 'target_scope_mismatch' };
      }
    }

    let retainedVideoPath: string | undefined;
    let pinnedVideoFd: number | undefined;
    let pinnedVideoSize: number | undefined;
    if (req.kind === 'video' && req.filePath) {
      if (!isPathInsideCapturesDir(req.filePath)) {
        return { requestId: '', ok: false, error: 'invalid_capture_path' };
      }
      const resolved = path.resolve(req.filePath);
      const entry = tempCaptures.get(resolved);
      if (!entry || !entry.recordingCompleted || entry.active) {
        return { requestId: '', ok: false, error: 'invalid_capture_file' };
      }
      if (!existsSync(resolved)) {
        return { requestId: '', ok: false, error: 'capture_file_missing' };
      }
      const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      let fd: number;
      try {
        const realDir = realpathSync(capturesDir);
        const realFile = realpathSync(resolved);
        if (!realFile.startsWith(`${realDir}${path.sep}`)) {
          return { requestId: '', ok: false, error: 'invalid_capture_path' };
        }
        fd = openSync(resolved, openFlags);
      } catch {
        return { requestId: '', ok: false, error: 'invalid_capture_file' };
      }
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || (entry.dev !== undefined && st.dev !== entry.dev) || (entry.ino !== undefined && st.ino !== entry.ino)) {
          closeSync(fd);
          return { requestId: '', ok: false, error: 'invalid_capture_file' };
        }
        if (st.size <= 0) {
          closeSync(fd);
          return { requestId: '', ok: false, error: 'empty_payload' };
        }
        if (st.size > PC_SCREEN_CAPTURE_LIMITS.maxVideoBytes) {
          closeSync(fd);
          return { requestId: '', ok: false, error: 'video_too_large' };
        }
        pinnedVideoFd = fd;
        pinnedVideoSize = st.size;
      } catch {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        return { requestId: '', ok: false, error: 'invalid_capture_file' };
      }
      retainedVideoPath = resolved;
      entry.deliveryRefs += 1;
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
      const startedAt = Date.now();
      const initialWaitMs = req.kind === 'video'
        ? PC_SCREEN_CAPTURE_LIMITS.deliveryProgressTimeoutMs
        : PC_SCREEN_CAPTURE_LIMITS.deliveryAckTimeoutMs;
      const timer = setTimeout(() => {
        const current = pendingDeliveries.get(requestId);
        pendingDeliveries.delete(requestId);
        if (current) closePendingVideoFd(current);
        resolve({ requestId, ok: false, error: 'delivery_ack_timeout' });
      }, initialWaitMs);
      if (typeof timer.unref === 'function') timer.unref();
      const pendingRecord = {
        timer,
        startedAt,
        scopeGen: genAtStart,
        scope: scopeAtStart,
        videoPath: retainedVideoPath,
        videoFd: pinnedVideoFd,
        videoSize: pinnedVideoSize,
        resolve,
      };
      pendingDeliveries.set(requestId, pendingRecord);
      if (deps.sendToRenderer) {
        deps.sendToRenderer(PC_APP_SCREEN_CAPTURE_CHANNELS.deliverCapture, payload);
      } else {
        clearTimeout(timer);
        pendingDeliveries.delete(requestId);
        closePendingVideoFd(pendingRecord);
        resolve({ requestId, ok: false, error: 'renderer_unavailable' });
      }
    });

    if (retainedVideoPath) {
      const entry = tempCaptures.get(retainedVideoPath);
      if (entry) {
        entry.deliveryRefs = Math.max(0, entry.deliveryRefs - 1);
        maybeUnlinkTempEntry(entry.filePath);
      }
    }

    if (genAtStart !== scopeGeneration) {
      return { requestId, ok: false, error: 'scope_changed' };
    }

    if (ack.ok && req.focusMainWindow !== false) {
      void deps.focusMainWindow?.();
    } else if (!ack.ok && ack.error !== 'scope_changed') {
      if (req.kind === 'text' && req.text) {
        void Promise.resolve(deps.copyTextToClipboard?.(req.text)).catch(() => {});
      } else if (req.kind === 'image' && req.bytesBase64) {
        try {
          void Promise.resolve(deps.copyPngBufferToClipboard?.(Buffer.from(req.bytesBase64, 'base64'))).catch(() => {});
        } catch {
          // ignore
        }
      }
      deps.showNotification?.('IM.codes', ack.error || 'Capture delivery failed');
    }
    return ack;
  }

  function readDeliveryFile(req: PcCaptureReadDeliveryFileRequest): PcCaptureReadDeliveryFileResult {
    const requestId = typeof req?.requestId === 'string' ? req.requestId.trim() : '';
    if (!requestId) return { ok: false, error: 'invalid_request_id' };
    const pending = pendingDeliveries.get(requestId);
    if (!pending) return { ok: false, error: 'delivery_not_found' };
    if (pending.scopeGen !== scopeGeneration) return { ok: false, error: 'scope_changed' };
    if (deps.getActiveScope && !scopesEqual(pending.scope, getCurrentScope())) {
      return { ok: false, error: 'scope_changed' };
    }
    if (pending.videoFd === undefined || pending.videoSize === undefined) {
      return { ok: false, error: 'invalid_capture_file' };
    }
    const totalBytes = pending.videoSize;
    if (totalBytes <= 0) return { ok: false, error: 'empty_payload' };
    if (totalBytes > PC_SCREEN_CAPTURE_LIMITS.maxVideoBytes) {
      return { ok: false, error: 'video_too_large' };
    }
    const rawOffset = typeof req.offset === 'number' && Number.isFinite(req.offset) ? Math.floor(req.offset) : 0;
    const safeOffset = Math.max(0, Math.min(rawOffset, totalBytes));
    const maxChunk = PC_SCREEN_CAPTURE_LIMITS.maxDeliveryChunkBytes;
    const rawLen = typeof req.length === 'number' && Number.isFinite(req.length) ? Math.floor(req.length) : maxChunk;
    const clampedLen = Math.max(1, Math.min(rawLen, maxChunk));
    const toRead = Math.min(clampedLen, totalBytes - safeOffset);
    if (toRead <= 0) {
      return { ok: true, data: new Uint8Array(0), offset: safeOffset, totalBytes, eof: true };
    }
    try {
      // Read directly from the pinned kernel file descriptor opened during deliverCapture
      // so path replacement or symlink swaps after start cannot alter delivered bytes.
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(pending.videoFd, buf, 0, toRead, safeOffset);
      const chunk = new Uint8Array(buf.buffer, buf.byteOffset, bytesRead).slice();
      return {
        ok: true,
        data: chunk,
        offset: safeOffset,
        totalBytes,
        eof: safeOffset + bytesRead >= totalBytes,
      };
    } catch {
      return { ok: false, error: 'read_failed' };
    }
  }

  function handleDeliveryProgress(progress: PcCaptureDeliveryProgress): void {
    const id = typeof progress?.requestId === 'string' ? progress.requestId : '';
    const pending = pendingDeliveries.get(id);
    if (!pending) return;
    if (pending.scopeGen !== scopeGeneration) return;
    if (deps.getActiveScope && !scopesEqual(pending.scope, getCurrentScope())) return;
    const elapsed = Date.now() - pending.startedAt;
    const remainingHardCap = PC_SCREEN_CAPTURE_LIMITS.deliveryMaxUploadMs - elapsed;
    if (remainingHardCap <= 0) return;
    clearTimeout(pending.timer);
    const nextWait = Math.min(PC_SCREEN_CAPTURE_LIMITS.deliveryProgressTimeoutMs, remainingHardCap);
    pending.timer = setTimeout(() => {
      const current = pendingDeliveries.get(id);
      if (!current) return;
      pendingDeliveries.delete(id);
      closePendingVideoFd(current);
      current.resolve({ requestId: id, ok: false, error: 'delivery_ack_timeout' });
    }, nextWait);
    if (typeof pending.timer.unref === 'function') pending.timer.unref();
  }

  function handleDeliveryAck(ack: PcCaptureDeliveryAck): void {
    const id = typeof ack?.requestId === 'string' ? ack.requestId : '';
    const pending = pendingDeliveries.get(id);
    if (!pending) return;
    if (pending.scopeGen !== scopeGeneration) {
      pendingDeliveries.delete(id);
      clearTimeout(pending.timer);
      closePendingVideoFd(pending);
      pending.resolve({ requestId: id, ok: false, error: 'scope_changed' });
      return;
    }
    if (deps.getActiveScope && !scopesEqual(pending.scope, getCurrentScope())) {
      pendingDeliveries.delete(id);
      clearTimeout(pending.timer);
      closePendingVideoFd(pending);
      pending.resolve({ requestId: id, ok: false, error: 'scope_changed' });
      return;
    }
    pendingDeliveries.delete(id);
    clearTimeout(pending.timer);
    closePendingVideoFd(pending);
    pending.resolve(ack);
  }

  async function startScreenshot(): Promise<PcScreenCaptureCommandResult> {
    const genAtStart = scopeGeneration;
    const scopeAtStart = getCurrentScope();
    const granted = await ensureMacScreenPermission();
    if (isCaptureCommandStale(genAtStart, scopeAtStart)) {
      return { ok: false, error: 'scope_changed', state: buildSnapshot() };
    }
    if (!granted) {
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
      if (isCaptureCommandStale(genAtStart, scopeAtStart)) {
        return { ok: false, error: 'scope_changed', state: buildSnapshot() };
      }
      lastError = null;
      emitChanged();
      return { ok: true, state: buildSnapshot() };
    } catch (err) {
      if (isCaptureCommandStale(genAtStart, scopeAtStart)) {
        return { ok: false, error: 'scope_changed', state: buildSnapshot() };
      }
      const msg = err instanceof Error ? err.message : 'screenshot_failed';
      lastError = msg;
      emitChanged();
      return { ok: false, error: msg, state: buildSnapshot() };
    }
  }

  async function startRecording(): Promise<PcScreenCaptureCommandResult> {
    const genAtStart = scopeGeneration;
    const scopeAtStart = getCurrentScope();
    const granted = await ensureMacScreenPermission();
    if (isCaptureCommandStale(genAtStart, scopeAtStart)) {
      return { ok: false, error: 'scope_changed', state: buildSnapshot() };
    }
    if (!granted) {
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
      if (isCaptureCommandStale(genAtStart, scopeAtStart)) {
        return { ok: false, error: 'scope_changed', state: buildSnapshot() };
      }
      lastError = null;
      emitChanged();
      return { ok: true, state: buildSnapshot() };
    } catch (err) {
      if (isCaptureCommandStale(genAtStart, scopeAtStart)) {
        return { ok: false, error: 'scope_changed', state: buildSnapshot() };
      }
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

  async function togglePauseRecording(): Promise<PcScreenCaptureCommandResult> {
    const ok = overlay?.togglePauseActiveRecording?.() ?? false;
    emitChanged();
    return ok
      ? { ok: true, state: buildSnapshot() }
      : { ok: false, error: 'no_active_recording', state: buildSnapshot() };
  }

  async function abortRecording(): Promise<PcScreenCaptureCommandResult> {
    const ok = overlay?.abortActiveRecording?.() ?? false;
    emitChanged();
    return ok
      ? { ok: true, state: buildSnapshot() }
      : { ok: false, error: 'no_active_recording', state: buildSnapshot() };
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
    const curScope = getCurrentScope();
    if (deps.getActiveScope && !curScope) {
      targetSessions = [];
      targetSessionsScope = null;
      emitChanged();
      return [];
    }
    targetSessions = sanitizeTargetSessions(sessions);
    targetSessionsScope = curScope ? { ...curScope } : null;
    emitChanged();
    return targetSessions;
  };

  const getCapabilities = async (query?: PcCaptureCapabilitiesQuery): Promise<PcCaptureTranslateCapabilities> => {
    cachedCapabilities = await ocrEngine.probeCapabilities(currentConfig, query);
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
    PC_APP_SCREEN_CAPTURE_CHANNELS.readDeliveryFile,
    PC_APP_SCREEN_CAPTURE_CHANNELS.deliveryProgress,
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
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.getCapabilities, async (event, query) => {
      assertTrusted(event);
      return getCapabilities(query as PcCaptureCapabilitiesQuery | undefined);
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.readDeliveryFile, async (event, req) => {
      assertTrusted(event);
      return readDeliveryFile(req as PcCaptureReadDeliveryFileRequest);
    });
    ipcMain.handle(PC_APP_SCREEN_CAPTURE_CHANNELS.deliveryProgress, async (event, progress) => {
      assertTrusted(event);
      handleDeliveryProgress(progress as PcCaptureDeliveryProgress);
      return { ok: true };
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
    scopeGeneration += 1;
    unregisterShortcuts();
    overlay?.close();
    rejectPendingDeliveries('controller_stopped');
  };

  const disposeSync = (): void => {
    stop();
    ocrEngine.dispose();
    cleanupAllTempCapturesSync();
  };

  return {
    start,
    stop,
    disposeSync,
    dispose: disposeSync,
    onActiveScopeChanged,
    onPrimaryAccountBound,
    getState,
    updateConfig,
    startScreenshot,
    startRecording,
    stopRecording,
    togglePauseRecording,
    abortRecording,
    isRecordingActive: () => overlay?.isRecordingActive() ?? false,
    isRecordingPaused: () => overlay?.isRecordingPaused?.() ?? false,
    checkPermission,
    openPermissionSettings,
    syncTargetSessions,
    getCapabilities,
    deliverCapture,
    readDeliveryFile,
    handleDeliveryProgress,
    handleDeliveryAck,
    registerIpc,
    unregisterIpc,
  };
}
