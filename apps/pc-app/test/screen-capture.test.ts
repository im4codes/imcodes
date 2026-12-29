import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RECORD_SHORTCUT,
  DEFAULT_SCREENSHOT_SHORTCUT,
  PC_APP_SCREEN_CAPTURE_CHANNELS,
  createDefaultPcScreenCaptureConfig,
  normalizePcScreenCaptureConfig,
  sanitizeTargetSessions,
  validateLoopbackHttpUrl,
  writePcAppSharedScreenCaptureJson,
} from '../src/shared-pc-screen-capture.js';
import {
  createPcAppScreenCaptureController,
  type CaptureOverlayHostApi,
  type GlobalShortcutLike,
} from '../src/screen-capture.js';
import {
  clearAnnotations,
  computeDpiCropRect,
  createAnnotationHistory,
  nextStepNumber,
  placeToolbarNearRect,
  pushAnnotation,
  redoAnnotation,
  undoAnnotation,
} from '../src/screen-capture-annotation.js';
import { buildAppMenuTemplate } from '../src/menu.js';
import { createPcAppElectronBuilderConfig } from '../electron-builder.config.mjs';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from '../src/voice-ipc.js';

function createFakeIpcMain() {
  const handlers = new Map<string, (...args: any[]) => any>();
  const ipcMain: PcAppIpcMainLike = {
    handle: (ch, handler) => {
      handlers.set(ch, handler);
    },
    removeHandler: (ch) => {
      handlers.delete(ch);
    },
  };
  return { ipcMain, handlers };
}

function createFakeShortcuts() {
  const callbacks = new Map<string, () => void>();
  const blocked = new Set<string>();
  const gs: GlobalShortcutLike = {
    register: vi.fn((accel, cb) => {
      if (blocked.has(accel)) return false;
      callbacks.set(accel, cb);
      return true;
    }),
    unregister: vi.fn((accel) => {
      callbacks.delete(accel);
    }),
    isRegistered: (accel) => callbacks.has(accel),
  };
  return { gs, callbacks, blocked };
}

describe('PC App screen capture contract, controller, annotations & packaging', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-screen-capture-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates loopback LLM URLs and config invariants strictly', () => {
    expect(validateLoopbackHttpUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434');
    expect(validateLoopbackHttpUrl('http://localhost:1234/')).toBe('http://localhost:1234');
    expect(validateLoopbackHttpUrl('http://[::1]:11434')).toBe('http://[::1]:11434');

    // Reject non-loopback SSRF, credentials, non-http, query smuggling
    expect(validateLoopbackHttpUrl('http://192.168.1.10:11434')).toBeNull();
    expect(validateLoopbackHttpUrl('https://api.openai.com/v1')).toBeNull();
    expect(validateLoopbackHttpUrl('http://user:pass@127.0.0.1:11434')).toBeNull();
    expect(validateLoopbackHttpUrl('file:///etc/passwd')).toBeNull();
    expect(validateLoopbackHttpUrl('http://127.0.0.1:11434?redirect=https://evil.com')).toBeNull();

    const defaults = createDefaultPcScreenCaptureConfig();
    expect(defaults.screenshotShortcut).toBe('CommandOrControl+Alt+A');
    expect(defaults.recordShortcut).toBe('CommandOrControl+Alt+R');
    expect(DEFAULT_SCREENSHOT_SHORTCUT).toBe('CommandOrControl+Alt+A');
    expect(DEFAULT_RECORD_SHORTCUT).toBe('CommandOrControl+Alt+R');

    expect(normalizePcScreenCaptureConfig({
      ...defaults,
      screenshotShortcut: 'CommandOrControl+Alt+X',
      recordShortcut: 'CommandOrControl+Alt+X',
    })).toEqual({ ok: false, error: 'duplicate_shortcut' });

    expect(normalizePcScreenCaptureConfig({
      ...defaults,
      localLlmEndpoint: 'http://10.0.0.5:11434',
    })).toEqual({ ok: false, error: 'non_loopback_llm_endpoint' });
  });

  it('memoizes shared JSON/CJS/DTS generation with mtimeMs+size cache', () => {
    const out1 = path.join(tempDir, 'g1', 'shared-pc-screen-capture.json');
    const out2 = path.join(tempDir, 'g2', 'shared-pc-screen-capture.json');
    const first = writePcAppSharedScreenCaptureJson({ outFile: out1 });
    const t0 = Date.now();
    const second = writePcAppSharedScreenCaptureJson({ outFile: out2 });
    const elapsed = Date.now() - t0;
    expect(second).toEqual(first);
    expect(existsSync(out1)).toBe(true);
    expect(existsSync(out2)).toBe(true);
    expect(elapsed).toBeLessThan(200);
  });

  it('manages globalShortcut registration, conflict reporting, IPC trust, and clean teardown', async () => {
    const { gs, callbacks, blocked } = createFakeShortcuts();
    const opened: string[] = [];
    let overlayHost: CaptureOverlayHostApi | null = null;
    let recordingActive = false;

    const controller = createPcAppScreenCaptureController({
      isTrustedSender: (ev) => Boolean(ev?.senderFrame),
      userDataDir: tempDir,
      platform: 'darwin',
      globalShortcut: gs,
      getScreenPermissionStatus: () => 'granted',
      ocrEngine: {
        probeCapabilities: async () => ({
          ocrAvailable: true,
          ocrEngine: 'apple_vision',
          translateAvailable: false,
          translateEngine: null,
          availableEngines: [],
        }),
        recognizePng: async () => ({ ok: true, text: 'hello', hits: [], engine: 'apple_vision' }),
        translateText: async () => ({ ok: false, targetLang: 'zh-Hans', error: 'no_translation_engine' }),
        dispose: vi.fn(),
      },
      overlayFactory: (host) => {
        overlayHost = host;
        return {
          openScreenshotOverlay: async () => { opened.push('screenshot'); },
          openRecordingOverlay: async () => { opened.push('record'); recordingActive = true; },
          stopActiveRecording: () => { recordingActive = false; return true; },
          isRecordingActive: () => recordingActive,
          isOverlayOpen: () => opened.length > 0,
          close: () => { opened.push('close'); recordingActive = false; },
        };
      },
    });

    const { ipcMain, handlers } = createFakeIpcMain();
    controller.registerIpc(ipcMain);
    expect(handlers.size).toBe(10);
    for (const [, handler] of handlers) {
      await expect(handler({ senderFrame: null } as PcAppIpcInvokeEventLike)).rejects.toThrow(
        'untrusted_screen_capture_ipc_sender',
      );
    }

    controller.start();
    expect(callbacks.has(DEFAULT_SCREENSHOT_SHORTCUT)).toBe(true);
    expect(callbacks.has(DEFAULT_RECORD_SHORTCUT)).toBe(true);

    // Trigger screenshot via shortcut
    callbacks.get(DEFAULT_SCREENSHOT_SHORTCUT)!();
    await Promise.resolve();
    expect(opened).toContain('screenshot');

    // Simulate conflict on updated record shortcut
    blocked.add('CommandOrControl+Alt+V');
    const updRes = await controller.updateConfig({
      recordShortcut: 'CommandOrControl+Alt+V',
    });
    expect(updRes.ok).toBe(true);
    expect(updRes.state?.screenshotShortcutRegistered).toBe(true);
    expect(updRes.state?.recordShortcutRegistered).toBe(false);
    expect(updRes.state?.shortcutErrors.record).toBe('shortcut_conflict');

    // Streaming temp recording file lifecycle & traversal rejection
    expect(overlayHost).not.toBeNull();
    const openedStream = overlayHost!.openRecordingStream('mp4');
    expect(openedStream.ok).toBe(true);
    if (!openedStream.ok) throw new Error('expected stream');
    expect(overlayHost!.appendRecordingChunk(openedStream.streamId, new Uint8Array([1, 2, 3, 4])).ok).toBe(true);
    const fin = overlayHost!.finishRecordingStream(openedStream.streamId);
    expect(fin.ok).toBe(true);
    expect(fin.bytesWritten).toBe(4);
    expect(existsSync(fin.filePath!)).toBe(true);

    // Traversal rejected on saveCaptureFileTo & deliverCapture
    expect(overlayHost!.saveCaptureFileTo('/etc/passwd', path.join(tempDir, 'out.mp4')).ok).toBe(false);
    const travDeliver = await controller.deliverCapture({
      kind: 'video',
      mode: 'attach',
      target: { serverId: 's1', serverName: 'S1', sessionName: 'deck_a_brain', label: 'A', isSub: false, isActive: true, state: 'idle' },
      fileName: 'evil.mp4',
      mimeType: 'video/mp4',
      filePath: '/etc/passwd',
    });
    expect(travDeliver.ok).toBe(false);
    expect(travDeliver.error).toBe('invalid_capture_path');

    // Dispose unregisters shortcuts and cleans temp captures
    controller.dispose();
    expect(callbacks.size).toBe(0);
    expect(existsSync(fin.filePath!)).toBe(false);
    controller.unregisterIpc(ipcMain);
    expect(handlers.size).toBe(0);
  });

  it('falls back to clipboard when capture delivery ack fails or times out', async () => {
    const copiedTexts: string[] = [];
    const notices: string[] = [];
    let deliveredReq: any = null;

    const controller = createPcAppScreenCaptureController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      copyTextToClipboard: (t) => copiedTexts.push(t),
      showNotification: (_t, b) => notices.push(b),
      sendToRenderer: (ch, payload) => {
        if (ch === PC_APP_SCREEN_CAPTURE_CHANNELS.deliverCapture) {
          deliveredReq = payload;
          queueMicrotask(() => {
            controller.handleDeliveryAck({ requestId: deliveredReq.requestId, ok: false, error: 'no_target_window' });
          });
        }
      },
    });

    const ack = await controller.deliverCapture({
      kind: 'text',
      mode: 'send_now',
      target: { serverId: 's1', serverName: 'S1', sessionName: 'deck_a_brain', label: 'A', isSub: false, isActive: true, state: 'idle' },
      fileName: 'ocr.txt',
      mimeType: 'text/plain',
      text: 'Recognized OCR line',
    });
    expect(ack.ok).toBe(false);
    expect(copiedTexts).toEqual(['Recognized OCR line']);
    expect(notices).toEqual(['no_target_window']);
    controller.dispose();
  });

  it('supports vector annotation undo/redo/clear/step and DPI-aware cropping', () => {
    let hist = createAnnotationHistory();
    expect(nextStepNumber(hist)).toBe(1);
    hist = pushAnnotation(hist, { id: '1', tool: 'rect', color: '#ef4444', width: 2, x1: 0, y1: 0, x2: 50, y2: 40 });
    hist = pushAnnotation(hist, { id: '2', tool: 'step', color: '#ef4444', width: 2, x1: 10, y1: 10, stepNumber: 1 });
    expect(nextStepNumber(hist)).toBe(2);
    hist = undoAnnotation(hist);
    expect(hist.shapes).toHaveLength(1);
    hist = redoAnnotation(hist);
    expect(hist.shapes).toHaveLength(2);
    hist = clearAnnotations(hist);
    expect(hist.shapes).toHaveLength(0);
    hist = undoAnnotation(hist);
    expect(hist.shapes).toHaveLength(2);

    // Retina 2x
    expect(computeDpiCropRect({ x: 100, y: 50, w: 200, h: 100 }, 1440, 900, 2880, 1800)).toEqual({
      x: 200, y: 100, w: 400, h: 200,
    });
    // Windows 1.25x clamped safely at right/bottom edge
    expect(computeDpiCropRect({ x: 1500, y: 800, w: 200, h: 200 }, 1536, 864, 1920, 1080)).toEqual({
      x: 1875, y: 1000, w: 45, h: 80,
    });

    // Toolbar stays inside viewport
    const pos = placeToolbarNearRect({ x: 100, y: 850, w: 200, h: 40 }, 400, 40, 1440, 900);
    expect(pos.top).toBeLessThan(850);
    expect(pos.left).toBeGreaterThanOrEqual(8);

    // Target session sanitization caps & dedupes
    const sessions = sanitizeTargetSessions([
      { serverId: 's1', serverName: 'Mac', sessionName: 'deck_a_brain', label: 'A', isSub: false, isActive: true, state: 'idle' },
      { serverId: 's1', serverName: 'Mac', sessionName: 'deck_a_brain', label: 'Dup', isSub: false, isActive: true, state: 'idle' },
      { serverId: '', sessionName: 'invalid' },
    ]);
    expect(sessions).toHaveLength(1);
  });

  it('wires menu entries, NSScreenCaptureUsageDescription, and isolated capture overlay preload', () => {
    const macMenu = buildAppMenuTemplate({
      platform: 'darwin',
      appName: 'IM.codes',
      servers: [],
      activeOrigin: 'https://im.codes',
      onSelectServer: () => {},
      onAddServer: () => {},
      onRemoveServer: () => {},
      onReload: () => {},
      onForceReload: () => {},
      onToggleDevTools: () => {},
      onClearSession: () => {},
      onBindFallback: () => {},
      onOpenDocs: () => {},
    });
    const appSub = macMenu[0]?.submenu ?? [];
    expect(appSub.some((item) => item.id === 'app:screenshot')).toBe(true);
    expect(appSub.some((item) => item.id === 'app:record-screen')).toBe(true);

    const builderCfg = createPcAppElectronBuilderConfig({ platform: 'darwin', includeVisionOcr: true });
    expect(builderCfg.mac.extendInfo.NSScreenCaptureUsageDescription).toBeTruthy();

    const overlayPreload = readFileSync(path.resolve(__dirname, '../src/capture-overlay-preload.cts'), 'utf8')
      .replace(/\/\/.*$/gm, '');
    expect(overlayPreload).not.toMatch(/cookie|auth|require\(['"]node:fs/i);
  });
});
