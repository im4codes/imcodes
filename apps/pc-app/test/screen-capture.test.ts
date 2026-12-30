import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RECORD_SHORTCUT,
  DEFAULT_SCREENSHOT_SHORTCUT,
  PC_APP_SCREEN_CAPTURE_CHANNELS,
  PC_SCREEN_CAPTURE_LIMITS,
  createDefaultPcScreenCaptureConfig,
  getCaptureTargetKey,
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
  applySelectionHandleDrag,
  clearAnnotations,
  computeDpiCropRect,
  createAnnotationHistory,
  hitTestSelectionHandle,
  nextStepNumber,
  placeFloatingBarOutsideRect,
  placeToolbarNearRect,
  pushAnnotation,
  redoAnnotation,
  undoAnnotation,
} from '../src/screen-capture-annotation.js';
import {
  CAPTURE_OVERLAY_INDEX_URL,
  CAPTURE_OVERLAY_PARTITION,
  CAPTURE_OVERLAY_SCHEME,
  buildOverlayHtml,
  createElectronCaptureOverlayController,
  resolveOverlayRendererScriptPath,
} from '../src/screen-capture-overlay.js';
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

function createMockOverlayDom() {
  const elements = new Map<string, any>();
  const makeCtx = () => ({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    ellipse: vi.fn(),
    arc: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    imageSmoothingEnabled: true,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    font: '',
    textAlign: '',
    textBaseline: '',
    globalAlpha: 1,
  });
  const makeEl = (tag: string, id = '') => {
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const el: any = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      dataset: {},
      children: [] as any[],
      value: '',
      checked: false,
      textContent: '',
      innerHTML: '',
      width: 1440,
      height: 900,
      offsetWidth: 320,
      offsetHeight: 40,
      className: '',
      classList: {
        toggle: vi.fn(),
        add: vi.fn(),
        remove: vi.fn(),
      },
      getContext: () => makeCtx(),
      addEventListener: (ev: string, fn: (...args: any[]) => any) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      dispatchEvent: (ev: string, payload: any = {}) => {
        for (const fn of listeners.get(ev) ?? []) fn(payload);
      },
      appendChild: (child: any) => {
        el.children.push(child);
      },
      querySelectorAll: () => [],
      focus: vi.fn(),
      click: () => {
        if (typeof el.onclick === 'function') return el.onclick();
        return undefined;
      },
      toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
    };
    return el;
  };
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = makeEl(id.includes('text') ? 'textarea' : 'div', id);
      elements.set(id, el);
    }
    return el;
  };
  let initCb: ((payload: any) => void) | null = null;
  let stopCb: (() => void) | null = null;
  let controlCb: ((action: string) => void) | null = null;
  const closeSpy = vi.fn();
  const copyPngSpy = vi.fn(async () => ({ ok: false, error: 'clipboard_denied' }));
  const savePngSpy = vi.fn(async () => ({ ok: false, error: 'cancelled' }));
  const deliverSpy = vi.fn(async () => ({ ok: false, error: 'video_too_large' }));
  const windowListeners = new Map<string, Array<(...args: any[]) => any>>();

  const sandbox: any = {
    window: {
      innerWidth: 1440,
      innerHeight: 900,
      devicePixelRatio: 2,
      addEventListener: (ev: string, fn: (...args: any[]) => any) => {
        const list = windowListeners.get(ev) ?? [];
        list.push(fn);
        windowListeners.set(ev, list);
      },
      __IMCODES_CAPTURE_OVERLAY__: {
        onInit: (cb: (payload: any) => void) => { initCb = cb; },
        onStopCommand: (cb: () => void) => { stopCb = cb; },
        onControlCommand: (cb: (action: string) => void) => { controlCb = cb; },
        close: closeSpy,
        copyPng: copyPngSpy,
        copyText: vi.fn(async () => ({ ok: true })),
        copyVideo: vi.fn(async () => ({ ok: true })),
        savePng: savePngSpy,
        saveVideo: vi.fn(async () => ({ ok: false, error: 'cancelled' })),
        ocr: vi.fn(async () => ({ ok: true, text: 'Hello' })),
        translate: vi.fn(async () => ({ ok: true, translatedText: '你好' })),
        getCapabilities: vi.fn(async () => ({ translateAvailable: false })),
        deliver: deliverSpy,
        recordingOpen: vi.fn(async () => ({ ok: true, streamId: 's1', filePath: '/tmp/x.mp4' })),
        recordingChunk: vi.fn(async () => ({ ok: true, bytesWritten: 4 })),
        recordingFinish: vi.fn(async () => ({ ok: true, filePath: '/tmp/x.mp4', bytesWritten: 4 })),
        recordingAbort: vi.fn(async () => {}),
        setRecordingState: vi.fn(async () => {}),
        setClickThrough: vi.fn(async () => {}),
      },
    },
    document: {
      activeElement: { tagName: 'BODY' },
      getElementById: getEl,
      createElement: (tag: string) => makeEl(tag),
      querySelector: () => null,
    },
    Image: class MockImage {
      naturalWidth = 2880;
      naturalHeight = 1800;
      onload: (() => void) | null = null;
      set src(_v: string) {
        if (this.onload) this.onload();
      }
    },
    MediaRecorder: { isTypeSupported: () => false },
    navigator: { mediaDevices: { getUserMedia: vi.fn() } },
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Uint8Array,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    JSON,
  };
  return {
    sandbox,
    getEl,
    triggerInit: (payload: any) => initCb?.(payload),
    triggerStop: () => stopCb?.(),
    triggerControl: (action: string) => controlCb?.(action),
    closeSpy,
    copyPngSpy,
    savePngSpy,
    deliverSpy,
  };
}

describe('PC App screen capture contract, controller, overlay, scope isolation & packaging', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-screen-capture-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates loopback LLM URLs, config invariants, and composite target keys strictly', () => {
    expect(validateLoopbackHttpUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434');
    expect(validateLoopbackHttpUrl('http://localhost:1234/')).toBe('http://localhost:1234');
    expect(validateLoopbackHttpUrl('http://[::1]:11434')).toBe('http://[::1]:11434');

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
    expect(PC_SCREEN_CAPTURE_LIMITS.maxLocalRecordBytes).toBeGreaterThan(PC_SCREEN_CAPTURE_LIMITS.maxVideoBytes);

    expect(normalizePcScreenCaptureConfig({
      ...defaults,
      screenshotShortcut: 'CommandOrControl+Alt+X',
      recordShortcut: 'CommandOrControl+Alt+X',
    })).toEqual({ ok: false, error: 'duplicate_shortcut' });

    expect(normalizePcScreenCaptureConfig({
      ...defaults,
      localLlmEndpoint: 'http://10.0.0.5:11434',
    })).toEqual({ ok: false, error: 'non_loopback_llm_endpoint' });

    const a = { serverId: 's1', serverName: 'A', sessionName: 'deck_x', label: 'X', isSub: false, isActive: false, state: 'idle', accountUserId: 'u1' };
    const b = { ...a, accountUserId: 'u2' };
    expect(getCaptureTargetKey(a)).not.toBe(getCaptureTargetKey(b));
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

  it('parses and drives the production capture-overlay-renderer.js script end-to-end', async () => {
    const scriptPath = resolveOverlayRendererScriptPath();
    const scriptSource = readFileSync(scriptPath, 'utf8');
    // Must parse cleanly with zero double-escape syntax errors.
    const compiled = new vm.Script(scriptSource, { filename: 'capture-overlay-renderer.js' });
    const dom = createMockOverlayDom();
    compiled.runInNewContext(dom.sandbox);

    // HTML shell references the built script and always exposes OCR picker & status banner.
    const html = buildOverlayHtml();
    expect(html).toContain('<script src="/capture-overlay-renderer.js"></script>');
    expect(html).toContain('id="ocr-pick-btn"');
    expect(html).toContain('id="status-banner"');
    expect(html).not.toContain('script-src \'unsafe-inline\'');

    // Drive onInit with NO active session: must NOT silently pick sessions[0].
    dom.triggerInit({
      mode: 'screenshot',
      sourceId: 'screen:1:0',
      frozenFrameDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      sessions: [
        { serverId: 's1', serverName: 'S1', sessionName: 'deck_first', label: 'First', isSub: false, isActive: false, state: 'idle' },
      ],
      capabilities: { translateAvailable: false },
      translateTargetLang: 'zh-Hans',
    });
    expect(dom.getEl('send-active-btn').textContent).toBe('Choose AI');

    // Drag a selection rectangle on the ui canvas.
    const ui = dom.getEl('ui');
    ui.dispatchEvent('mousedown', { button: 0, clientX: 100, clientY: 100 });
    ui.dispatchEvent('mousemove', { clientX: 300, clientY: 260 });
    ui.dispatchEvent('mouseup', {});
    expect(dom.getEl('toolbar').style.display).toBe('flex');

    // Failed copy / canceled save must keep overlay open and report status instead of closing.
    await dom.getEl('copy-btn').click();
    expect(dom.copyPngSpy).toHaveBeenCalledTimes(1);
    expect(dom.closeSpy).not.toHaveBeenCalled();
    expect(dom.getEl('status-banner').style.display).toBe('block');

    await dom.getEl('save-btn').click();
    expect(dom.savePngSpy).toHaveBeenCalledTimes(1);
    expect(dom.closeSpy).not.toHaveBeenCalled();

    // Clicking Send AI with no isActive opens the session picker instead of sending to sessions[0].
    dom.getEl('send-active-btn').click();
    expect(dom.getEl('session-panel').style.display).toBe('flex');
    expect(dom.deliverSpy).not.toHaveBeenCalled();
  });

  it('isolates overlay session partition, gates media permission, enforces Range streaming, strict display match, and open generation', async () => {
    let protocolHandler: ((req: Request) => Response | Promise<Response>) | null = null;
    let permHandler: ((wc: any, perm: string, cb: (ok: boolean) => void, details?: any) => void) | null = null;
    const windows: any[] = [];
    const handlers = new Map<string, (...args: any[]) => any>();
    let releaseSources!: () => void;
    let callCount = 0;

    const fakeSession: any = {
      protocol: {
        handle: (scheme: string, fn: any) => {
          expect(scheme).toBe(CAPTURE_OVERLAY_SCHEME);
          protocolHandler = fn;
        },
      },
      setPermissionRequestHandler: (fn: any) => { permHandler = fn; },
      setPermissionCheckHandler: vi.fn(),
    };

    class FakeBrowserWindow {
      webContents: any;
      destroyed = false;
      contentProtected = false;
      opts: any;
      constructor(opts: any) {
        this.opts = opts;
        this.webContents = {
          getURL: () => CAPTURE_OVERLAY_INDEX_URL,
          once: (ev: string, fn: () => void) => { if (ev === 'did-finish-load') this._loaded = fn; },
          send: vi.fn(),
        };
        windows.push(this);
      }
      _loaded: (() => void) | null = null;
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; }
      setAlwaysOnTop() {}
      setIgnoreMouseEvents() {}
      setContentProtection(v: boolean) { this.contentProtected = v; }
      on() {}
      show() {}
      focus() {}
      async loadURL(url: string) {
        this.loadedUrl = url;
        this._loaded?.();
      }
      loadedUrl = '';
    }

    const tempVideo = path.join(tempDir, 'captures', 'capture-abc.mp4');
    const controllerHost: CaptureOverlayHostApi = {
      getConfig: () => createDefaultPcScreenCaptureConfig(),
      getTargetSessions: () => [],
      getCapabilities: async () => ({ ocrAvailable: true, ocrEngine: 'apple_vision', translateAvailable: false, translateEngine: null, availableEngines: [] }),
      recognizePng: async () => ({ ok: true, text: '', hits: [], engine: 'apple_vision' }),
      translateText: async () => ({ ok: false, targetLang: 'zh-Hans', error: 'no_translation_engine' }),
      deliverCapture: async () => ({ requestId: '1', ok: false, error: 'video_too_large' }),
      copyPng: async () => ({ ok: true }),
      copyText: async () => ({ ok: true }),
      copyVideo: async () => ({ ok: true }),
      saveCaptureFileTo: () => ({ ok: true }),
      saveBufferWithDialog: async () => ({ ok: false }),
      openRecordingStream: () => {
        rmSync(path.dirname(tempVideo), { recursive: true, force: true });
        return { ok: true, streamId: 'abc', filePath: tempVideo };
      },
      appendRecordingChunk: () => ({ ok: true, bytesWritten: 10 }),
      finishRecordingStream: () => {
        mkdirSync(path.dirname(tempVideo), { recursive: true });
        writeFileSync(tempVideo, '0123456789');
        return { ok: true, filePath: tempVideo, bytesWritten: 10 };
      },
      abortRecordingStream: vi.fn(),
      releaseTempCapture: vi.fn(),
      onOverlayStateChanged: vi.fn(),
    };

    const overlay = createElectronCaptureOverlayController(controllerHost, {
      BrowserWindow: FakeBrowserWindow as any,
      desktopCapturer: {
        getSources: async () => {
          callCount += 1;
          if (callCount === 1) {
            await new Promise<void>((r) => { releaseSources = r; });
            return [{ id: 'screen:2', display_id: '222', thumbnail: { toDataURL: () => 'data:image/png;base64,AA==' } }];
          }
          if (callCount === 2) {
            return [{ id: 'screen:wrong', display_id: '999', thumbnail: { toDataURL: () => 'data:image/png;base64,BB==' } }];
          }
          return [{ id: 'screen:2', display_id: '222', thumbnail: { toDataURL: () => 'data:image/png;base64,CC==' } }];
        },
      } as any,
      screen: {
        getCursorScreenPoint: () => ({ x: 10, y: 10 }),
        getDisplayNearestPoint: () => ({ id: 222, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }),
      } as any,
      ipcMain: {
        handle: (ch: string, fn: any) => handlers.set(ch, fn),
        removeHandler: (ch: string) => handlers.delete(ch),
      } as any,
      dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined })) } as any,
      sessionFromPartition: (part: string) => {
        expect(part).toBe(CAPTURE_OVERLAY_PARTITION);
        return fakeSession;
      },
    });

    // Concurrent open: first call resolves AFTER second call fails with display mismatch -> stale first MUST NOT open a window.
    const p1 = overlay.openScreenshotOverlay();
    await expect(overlay.openScreenshotOverlay()).rejects.toThrow('display_source_not_found');
    releaseSources();
    await p1;
    expect(windows).toHaveLength(0);

    // Valid open uses isolated partition, webSecurity: true, contextIsolation: true, sandbox: true, and imcodes-capture:// URL.
    await overlay.openRecordingOverlay();
    expect(windows).toHaveLength(1);
    const win = windows[0];
    expect(win.opts.webPreferences.partition).toBe(CAPTURE_OVERLAY_PARTITION);
    expect(win.opts.webPreferences.webSecurity).toBe(true);
    expect(win.opts.webPreferences.contextIsolation).toBe(true);
    expect(win.opts.webPreferences.sandbox).toBe(true);
    expect(win.loadedUrl).toBe(CAPTURE_OVERLAY_INDEX_URL);

    // Permission handler distinguishes Electron 45 'display-capture' vs 'media'.
    const askPerm = (wc: any, perm: string, url: string, mediaTypes?: string[]) =>
      new Promise<boolean>((resolve) => {
        permHandler!(wc, perm, resolve, { requestingUrl: url, mediaTypes });
      });
    expect(await askPerm({}, 'media', CAPTURE_OVERLAY_INDEX_URL, ['video'])).toBe(false);
    expect(await askPerm(win.webContents, 'media', 'https://evil.example', ['video'])).toBe(false);
    expect(await askPerm(win.webContents, 'media', CAPTURE_OVERLAY_INDEX_URL, ['audio'])).toBe(false);
    expect(await askPerm(win.webContents, 'display-capture', CAPTURE_OVERLAY_INDEX_URL, ['video'])).toBe(false);
    // Once renderer prepares display capture, display-capture is granted ONLY to overlay top frame.
    await handlers.get('imcodes:capture-overlay:recording-state')!({ sender: win.webContents }, { active: false, allowMic: false, allowDisplay: true, insideCrop: false });
    expect(await askPerm(win.webContents, 'display-capture', CAPTURE_OVERLAY_INDEX_URL, ['video'])).toBe(true);
    expect(await askPerm(win.webContents, 'display-capture', 'https://evil.example', ['video'])).toBe(false);
    expect(await askPerm({}, 'display-capture', CAPTURE_OVERLAY_INDEX_URL, ['video'])).toBe(false);
    expect(await askPerm(win.webContents, 'media', CAPTURE_OVERLAY_INDEX_URL, ['video'])).toBe(true);

    // Recording state enables content protection so fullscreen floating bar is excluded from OS capture.
    await handlers.get('imcodes:capture-overlay:recording-state')!({ sender: win.webContents }, { active: true, allowMic: true, allowDisplay: true, insideCrop: true });
    expect(win.contentProtected).toBe(true);
    expect(await askPerm(win.webContents, 'media', CAPTURE_OVERLAY_INDEX_URL, ['audio'])).toBe(true);

    // Main process refuses overwriting an unclosed active recording stream.
    const firstOpen = await handlers.get('imcodes:capture-overlay:recording-open')!({ sender: win.webContents }, { ext: 'mp4' });
    expect(firstOpen.ok).toBe(true);
    const secondOpen = await handlers.get('imcodes:capture-overlay:recording-open')!({ sender: win.webContents }, { ext: 'mp4' });
    expect(secondOpen).toEqual({ ok: false, error: 'recording_stream_already_active' });
    await handlers.get('imcodes:capture-overlay:recording-abort')!({ sender: win.webContents }, { streamId: firstOpen.streamId });

    // Range streaming preview works ONLY for active token; arbitrary token returns 403.
    const fin = await handlers.get('imcodes:capture-overlay:recording-finish')!({ sender: win.webContents }, { streamId: 'abc' });
    expect(fin.previewUrl).toMatch(/^imcodes-capture:\/\/preview\//);
    const badRes = await protocolHandler!(new Request('imcodes-capture://preview/wrong-token'));
    expect(badRes.status).toBe(403);
    const rangeRes = await protocolHandler!(new Request(fin.previewUrl, { headers: { range: 'bytes=2-5' } }));
    expect(rangeRes.status).toBe(206);
    expect(await rangeRes.text()).toBe('2345');

    // Closing overlay releases completed temp video and clears preview token.
    overlay.close();
    expect(controllerHost.releaseTempCapture).toHaveBeenCalledWith(tempVideo);
    const afterCloseRes = await protocolHandler!(new Request(fin.previewUrl));
    expect(afterCloseRes.status).toBe(403);
  });

  it('invalidates sessions and in-flight delivery acks on scope/account/navigation change and manages temp retention', async () => {
    let scope = { origin: 'https://a.example', accountUserId: 'u1', rendererEpoch: 1 };
    const sent: any[] = [];
    const retainedDeletes: string[] = [];
    const controller = createPcAppScreenCaptureController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      getActiveScope: () => scope,
      copyVideoFileToClipboard: async (fp) => {
        retainedDeletes.push(fp);
        return { ok: true };
      },
      sendToRenderer: (ch, payload) => {
        if (ch === PC_APP_SCREEN_CAPTURE_CHANNELS.deliverCapture) sent.push(payload);
      },
    });

    const targetA = { serverId: 's1', serverName: 'S1', sessionName: 'deck_a', label: 'A', isSub: false, isActive: true, state: 'idle', accountUserId: 'u1' };
    controller.syncTargetSessions([targetA]);

    // Delivery to mismatched composite target is rejected.
    const mismatch = await controller.deliverCapture({
      kind: 'text',
      mode: 'attach',
      target: { ...targetA, accountUserId: 'u2' },
      fileName: 'x.txt',
      mimeType: 'text/plain',
      text: 'hi',
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error).toBe('target_scope_mismatch');

    // Switching scope while delivery is in-flight rejects pending ack with scope_changed.
    const inflight = controller.deliverCapture({
      kind: 'text',
      mode: 'attach',
      target: targetA,
      fileName: 'x.txt',
      mimeType: 'text/plain',
      text: 'hi',
    });
    expect(sent).toHaveLength(1);
    scope = { origin: 'https://b.example', accountUserId: 'u2', rendererEpoch: 2 };
    controller.onActiveScopeChanged('account_changed');
    expect(await inflight).toEqual({ requestId: sent[0].requestId, ok: false, error: 'scope_changed' });
    expect((await controller.getState()).sessionCount).toBe(0);

    controller.disposeSync();
  });

  it('manages globalShortcut registration, conflict reporting, IPC trust, and disposeSync teardown', async () => {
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
      copyVideoFileToClipboard: async () => ({ ok: true }),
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
    expect(handlers.size).toBe(12);
    for (const [, handler] of handlers) {
      await expect(handler({ senderFrame: null } as PcAppIpcInvokeEventLike)).rejects.toThrow(
        'untrusted_screen_capture_ipc_sender',
      );
    }

    controller.start();
    expect(callbacks.has(DEFAULT_SCREENSHOT_SHORTCUT)).toBe(true);
    expect(callbacks.has(DEFAULT_RECORD_SHORTCUT)).toBe(true);

    callbacks.get(DEFAULT_SCREENSHOT_SHORTCUT)!();
    await Promise.resolve();
    expect(opened).toContain('screenshot');

    blocked.add('CommandOrControl+Alt+V');
    const updRes = await controller.updateConfig({ recordShortcut: 'CommandOrControl+Alt+V' });
    expect(updRes.ok).toBe(true);
    expect(updRes.state?.recordShortcutRegistered).toBe(false);
    expect(updRes.state?.shortcutErrors.record).toBe('shortcut_conflict');

    // Completed file retained while copied to clipboard, cleaned on disposeSync.
    const openedStream = overlayHost!.openRecordingStream('mp4');
    if (!openedStream.ok) throw new Error('expected stream');
    expect(overlayHost!.appendRecordingChunk(openedStream.streamId, new Uint8Array([1, 2, 3, 4])).ok).toBe(true);
    const fin = overlayHost!.finishRecordingStream(openedStream.streamId);
    expect(fin.ok).toBe(true);
    expect((await overlayHost!.copyVideo(fin.filePath!)).ok).toBe(true);
    overlayHost!.releaseTempCapture(fin.filePath!);
    expect(existsSync(fin.filePath!)).toBe(true);

    controller.disposeSync();
    expect(callbacks.size).toBe(0);
    expect(existsSync(fin.filePath!)).toBe(false);
    controller.unregisterIpc(ipcMain);
  });

  it('supports selection resize handles, floating bar placement, undo/redo/clear, and DPI-aware cropping', () => {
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

    const rect = { x: 100, y: 100, w: 200, h: 150 };
    expect(hitTestSelectionHandle(rect, 300, 250, 8, true)).toBe('se');
    expect(hitTestSelectionHandle(rect, 150, 150, 8, true)).toBe('move');
    expect(applySelectionHandleDrag(rect, 'se', 40, 20, 1440, 900)).toEqual({ x: 100, y: 100, w: 240, h: 170 });
    expect(applySelectionHandleDrag(rect, 'move', -200, -200, 1440, 900)).toEqual({ x: 0, y: 0, w: 200, h: 150 });

    // Recording floating bar stays outside crop rect except fullscreen (insideCrop: true -> content protection).
    expect(placeFloatingBarOutsideRect({ x: 100, y: 0, w: 400, h: 300 }, 240, 40, 1440, 900).insideCrop).toBe(false);
    expect(placeFloatingBarOutsideRect({ x: 0, y: 0, w: 1440, h: 900 }, 240, 40, 1440, 900).insideCrop).toBe(true);

    expect(computeDpiCropRect({ x: 100, y: 50, w: 200, h: 100 }, 1440, 900, 2880, 1800)).toEqual({
      x: 200, y: 100, w: 400, h: 200,
    });
    expect(computeDpiCropRect({ x: 1500, y: 800, w: 200, h: 200 }, 1536, 864, 1920, 1080)).toEqual({
      x: 1875, y: 1000, w: 45, h: 80,
    });
    const pos = placeToolbarNearRect({ x: 100, y: 850, w: 200, h: 40 }, 400, 40, 1440, 900);
    expect(pos.top).toBeLessThan(850);

    const sessions = sanitizeTargetSessions([
      { serverId: 's1', serverName: 'Mac', sessionName: 'deck_a_brain', label: 'A', isSub: false, isActive: true, state: 'idle' },
      { serverId: 's1', serverName: 'Mac', sessionName: 'deck_a_brain', label: 'Dup', isSub: false, isActive: true, state: 'idle' },
      { serverId: '', sessionName: 'invalid' },
    ]);
    expect(sessions).toHaveLength(1);
  });

  it('wires menu entries, NSScreenCaptureUsageDescription, dual preload entrypoints, and isolated overlay preload', () => {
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

    const mainPreload = readFileSync(path.resolve(__dirname, '../src/preload.cts'), 'utf8');
    expect(mainPreload).toContain("contextBridge.exposeInMainWorld('imcodesPcApp'");
    expect(mainPreload).toContain('screenCapture: screenCaptureBridge');

    const overlayPreload = readFileSync(path.resolve(__dirname, '../src/capture-overlay-preload.cts'), 'utf8')
      .replace(/\/\/.*$/gm, '');
    expect(overlayPreload).not.toMatch(/cookie|auth|require\(['"]node:fs/i);
  });

  it('waits for delayed tail recording chunks before calling recordingFinish and surfaces chunk write errors', async () => {
    const events: string[] = [];
    let releaseTail!: () => void;
    let fakeRecorderInstance: any = null;

    class FakeMediaRecorder {
      state = 'inactive';
      ondataavailable: ((ev: any) => void) | null = null;
      onstop: (() => void) | null = null;
      constructor() {
        fakeRecorderInstance = this;
      }
      static isTypeSupported(mime: string) {
        return mime === 'video/webm';
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        // Fire delayed tail chunk right before onstop, mirroring real Chromium MediaRecorder.
        this.ondataavailable?.({
          data: {
            size: 3,
            arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => {
              releaseTail = () => resolve(new Uint8Array([7, 8, 9]).buffer);
            }),
          },
        });
        this.onstop?.();
      }
    }

    const scriptPath = resolveOverlayRendererScriptPath();
    const compiled = new vm.Script(readFileSync(scriptPath, 'utf8'), { filename: 'capture-overlay-renderer.js' });
    const dom = createMockOverlayDom();
    dom.sandbox.MediaRecorder = FakeMediaRecorder;
    dom.sandbox.navigator = {
      mediaDevices: {
        getUserMedia: async () => ({ getAudioTracks: () => [], getTracks: () => [{ stop: vi.fn() }] }),
      },
    };
    const origCreateEl = dom.sandbox.document.createElement;
    dom.sandbox.document.createElement = (tag: string) => {
      const el = origCreateEl(tag);
      if (tag === 'video') {
        el.play = async () => {};
        el.videoWidth = 1440;
        el.videoHeight = 900;
      }
      if (tag === 'canvas') {
        el.captureStream = () => ({ addTrack: vi.fn() });
      }
      return el;
    };
    dom.sandbox.window.__IMCODES_CAPTURE_OVERLAY__.recordingChunk = vi.fn(async (_sid: string, bytes: Uint8Array) => {
      events.push(`chunk:${Array.from(bytes).join(',')}`);
      return { ok: true, bytesWritten: bytes.byteLength };
    });
    dom.sandbox.window.__IMCODES_CAPTURE_OVERLAY__.recordingFinish = vi.fn(async () => {
      events.push('finish');
      return { ok: true, filePath: '/tmp/out.webm', bytesWritten: 3, previewUrl: 'imcodes-capture://preview/t1' };
    });
    dom.sandbox.window.__IMCODES_CAPTURE_OVERLAY__.recordingOpen = vi.fn(async () => {
      events.push('open');
      return { ok: true, streamId: 'sid-tail', filePath: '/tmp/out.webm' };
    });

    compiled.runInNewContext(dom.sandbox);
    dom.triggerInit({
      mode: 'record',
      sourceId: 'screen:1:0',
      frozenFrameDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      sessions: [],
      capabilities: { translateAvailable: false },
      translateTargetLang: 'zh-Hans',
    });

    const ui = dom.getEl('ui');
    ui.dispatchEvent('mousedown', { button: 0, clientX: 50, clientY: 50 });
    ui.dispatchEvent('mousemove', { clientX: 450, clientY: 350 });
    ui.dispatchEvent('mouseup', {});

    dom.getEl('rec-start-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    expect(fakeRecorderInstance).not.toBeNull();
    dom.getEl('rec-stop-btn').click();
    await Promise.resolve();
    await Promise.resolve();
    // recordingFinish MUST NOT run until the delayed tail chunk finishes writing.
    expect(events).toEqual(['open']);
    releaseTail();
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(['open', 'chunk:7,8,9', 'finish']);
    expect(dom.getEl('rec-video').src).toBe('imcodes-capture://preview/t1');
  });

  it('aborts opened recording stream on MediaRecorder start failure, hides bar/border in fullscreen, and allows clean retry', async () => {
    let attempt = 0;
    const aborted: string[] = [];
    const opened: string[] = [];

    class FlakyMediaRecorder {
      state = 'inactive';
      ondataavailable: ((ev: any) => void) | null = null;
      onstop: (() => void) | null = null;
      static isTypeSupported(mime: string) { return mime === 'video/webm'; }
      start() {
        attempt += 1;
        if (attempt === 1) throw new Error('encoder_start_boom');
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        this.onstop?.();
      }
    }

    const scriptPath = resolveOverlayRendererScriptPath();
    const compiled = new vm.Script(readFileSync(scriptPath, 'utf8'), { filename: 'capture-overlay-renderer.js' });
    const dom = createMockOverlayDom();
    dom.sandbox.MediaRecorder = FlakyMediaRecorder;
    dom.sandbox.navigator = {
      mediaDevices: {
        getUserMedia: async () => ({ getAudioTracks: () => [], getTracks: () => [{ stop: vi.fn() }] }),
      },
    };
    const origCreateEl = dom.sandbox.document.createElement;
    dom.sandbox.document.createElement = (tag: string) => {
      const el = origCreateEl(tag);
      if (tag === 'video') { el.play = async () => {}; el.videoWidth = 1440; el.videoHeight = 900; }
      if (tag === 'canvas') { el.captureStream = () => ({ addTrack: vi.fn() }); }
      return el;
    };
    dom.sandbox.window.__IMCODES_CAPTURE_OVERLAY__.recordingOpen = vi.fn(async () => {
      const id = `sid-${opened.length + 1}`;
      opened.push(id);
      return { ok: true, streamId: id, filePath: `/tmp/${id}.webm` };
    });
    dom.sandbox.window.__IMCODES_CAPTURE_OVERLAY__.recordingAbort = vi.fn(async (sid: string) => {
      aborted.push(sid);
    });

    compiled.runInNewContext(dom.sandbox);
    dom.triggerInit({
      mode: 'record',
      sourceId: 'screen:1:0',
      frozenFrameDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      sessions: [],
      capabilities: { translateAvailable: false },
      translateTargetLang: 'zh-Hans',
    });

    // Select fullscreen (insideCrop === true -> floating bar and border MUST both stay hidden).
    const ui = dom.getEl('ui');
    ui.dispatchEvent('mousedown', { button: 0, clientX: 0, clientY: 0 });
    ui.dispatchEvent('mousemove', { clientX: 1440, clientY: 900 });
    ui.dispatchEvent('mouseup', {});

    dom.getEl('rec-start-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toEqual(['sid-1']);
    expect(aborted).toEqual(['sid-1']);
    expect(dom.getEl('rec-bar').style.display).toBe('none');
    expect(dom.getEl('rec-border').style.display).toBe('none');

    // Retry succeeds cleanly with sid-2 while keeping bar/border hidden in fullscreen.
    dom.getEl('rec-start-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toEqual(['sid-1', 'sid-2']);
    expect(dom.getEl('rec-bar').style.display).toBe('none');
    expect(dom.getEl('rec-border').style.display).toBe('none');
  });

  it('stops acquired screen tracks if vid.play() rejects on startup and supports pause/resume/stop/abort control commands in fullscreen', async () => {
    const stoppedTracks: string[] = [];
    let playAttempt = 0;
    const pausedCalls: number[] = [];
    const resumedCalls: number[] = [];
    const aborted: string[] = [];

    class ControlMediaRecorder {
      state = 'inactive';
      ondataavailable: ((ev: any) => void) | null = null;
      onstop: (() => void) | null = null;
      static isTypeSupported(mime: string) { return mime === 'video/webm'; }
      start() { this.state = 'recording'; }
      pause() { this.state = 'paused'; pausedCalls.push(1); }
      resume() { this.state = 'recording'; resumedCalls.push(1); }
      stop() { this.state = 'inactive'; this.onstop?.(); }
    }

    const scriptPath = resolveOverlayRendererScriptPath();
    const compiled = new vm.Script(readFileSync(scriptPath, 'utf8'), { filename: 'capture-overlay-renderer.js' });
    const dom = createMockOverlayDom();
    dom.sandbox.MediaRecorder = ControlMediaRecorder;
    let streamSeq = 0;
    dom.sandbox.navigator = {
      mediaDevices: {
        getUserMedia: async () => {
          const id = `screen-track-${++streamSeq}`;
          return {
            getAudioTracks: () => [],
            getTracks: () => [{ stop: () => stoppedTracks.push(id) }],
          };
        },
      },
    };
    const origCreateEl = dom.sandbox.document.createElement;
    dom.sandbox.document.createElement = (tag: string) => {
      const el = origCreateEl(tag);
      if (tag === 'video') {
        el.play = async () => {
          playAttempt += 1;
          if (playAttempt === 1) throw new Error('play_rejected');
        };
        el.videoWidth = 1440;
        el.videoHeight = 900;
      }
      if (tag === 'canvas') {
        el.captureStream = () => ({ addTrack: vi.fn(), getTracks: () => [] });
      }
      return el;
    };
    dom.sandbox.window.__IMCODES_CAPTURE_OVERLAY__.recordingAbort = vi.fn(async (sid: string) => {
      aborted.push(sid);
    });

    compiled.runInNewContext(dom.sandbox);
    dom.triggerInit({
      mode: 'record',
      sourceId: 'screen:1:0',
      frozenFrameDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      sessions: [],
      capabilities: { translateAvailable: false },
      translateTargetLang: 'zh-Hans',
    });

    const ui = dom.getEl('ui');
    ui.dispatchEvent('mousedown', { button: 0, clientX: 0, clientY: 0 });
    ui.dispatchEvent('mousemove', { clientX: 1440, clientY: 900 });
    ui.dispatchEvent('mouseup', {});

    // Attempt 1: vid.play() rejects -> acquired screen track #1 MUST be stopped immediately.
    dom.getEl('rec-start-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    expect(stoppedTracks).toEqual(['screen-track-1']);

    // Attempt 2: fullscreen recording starts with floating bar hidden, controlled via control commands.
    dom.getEl('rec-start-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    expect(dom.getEl('rec-bar').style.display).toBe('none');
    dom.triggerControl('toggle_pause');
    await new Promise((r) => setTimeout(r, 10));
    expect(pausedCalls).toHaveLength(1);
    dom.triggerControl('toggle_pause');
    await new Promise((r) => setTimeout(r, 10));
    expect(resumedCalls).toHaveLength(1);
    dom.triggerControl('abort');
    await new Promise((r) => setTimeout(r, 20));
    expect(aborted).toEqual(['s1']);
    expect(stoppedTracks).toEqual(['screen-track-1', 'screen-track-2']);

    // Active recording menu switches from Start to Stop/Pause/Cancel and never calls onStartRecording.
    const onStartRec = vi.fn();
    const onStopRec = vi.fn();
    const onTogglePause = vi.fn();
    const onAbort = vi.fn();
    const activeMenu = buildAppMenuTemplate({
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
      recordingActive: true,
      recordingPaused: true,
      onStartRecording: onStartRec,
      onStopRecording: onStopRec,
      onTogglePauseRecording: onTogglePause,
      onAbortRecording: onAbort,
    });
    const appSub = activeMenu[0]?.submenu ?? [];
    const recItem = appSub.find((i) => i.id === 'app:record-screen');
    const pauseItem = appSub.find((i) => i.id === 'app:record-pause-resume');
    const cancelItem = appSub.find((i) => i.id === 'app:record-cancel');
    expect(recItem).toBeTruthy();
    expect(pauseItem?.label).toBe('Resume Recording');
    expect(cancelItem).toBeTruthy();
    recItem?.click?.();
    pauseItem?.click?.();
    cancelItem?.click?.();
    expect(onStartRec).not.toHaveBeenCalled();
    expect(onStopRec).toHaveBeenCalledTimes(1);
    expect(onTogglePause).toHaveBeenCalledTimes(1);
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('readDeliveryFile accepts only completed regular recordings via pinned fd and rejects arbitrary, active, or symlinked files', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-sc-read-'));
    try {
      const capturesDir = path.join(tmpDir, 'captures');
      mkdirSync(capturesDir, { recursive: true });
      const outsidePath = path.join(tmpDir, 'secret.txt');
      writeFileSync(outsidePath, 'TOP_SECRET');
      const fakeInsidePath = path.join(capturesDir, 'not-a-recording.mp4');
      writeFileSync(fakeInsidePath, 'FAKE_DATA');
      const symlinkPath = path.join(capturesDir, 'link.mp4');
      symlinkSync(outsidePath, symlinkPath);

      let activeScope = { origin: 'https://im.codes', accountUserId: 'u1', rendererEpoch: 1 };
      let dispatchedReq: any = null;
      let hostApi!: CaptureOverlayHostApi;
      const ctrl = createPcAppScreenCaptureController({
        isTrustedSender: () => true,
        userDataDir: tmpDir,
        getScreenPermissionStatus: () => 'granted',
        getActiveScope: () => activeScope,
        sendToRenderer: (_ch, payload) => {
          dispatchedReq = payload;
        },
        overlayFactory: (host) => {
          hostApi = host;
          return {
            openScreenshotOverlay: async () => {},
            openRecordingOverlay: async () => {},
            stopActiveRecording: () => false,
            isRecordingActive: () => false,
            isOverlayOpen: () => false,
            close: () => {},
          };
        },
      });
      await ctrl.startScreenshot();
      const { ipcMain, handlers } = createFakeIpcMain();
      ctrl.registerIpc(ipcMain);

      const target = {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_app_brain',
        label: 'Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
        accountUserId: 'u1',
        relayOrigin: null,
      };
      ctrl.syncTargetSessions([target]);

      // Arbitrary non-recording file & symlink inside capturesDir are rejected before delivery.
      expect(await ctrl.deliverCapture({
        kind: 'video', mode: 'send_now', target, fileName: 'fake.mp4', mimeType: 'video/mp4', filePath: fakeInsidePath,
      })).toMatchObject({ ok: false, error: 'invalid_capture_file' });
      expect(await ctrl.deliverCapture({
        kind: 'video', mode: 'send_now', target, fileName: 'link.mp4', mimeType: 'video/mp4', filePath: symlinkPath,
      })).toMatchObject({ ok: false, error: 'invalid_capture_file' });

      // Active unfinished recording is rejected.
      const started = hostApi.openRecordingStream('mp4');
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error('expected stream');
      expect(hostApi.appendRecordingChunk(started.streamId, Buffer.from('0123456789abcdef')).ok).toBe(true);
      expect(await ctrl.deliverCapture({
        kind: 'video', mode: 'send_now', target, fileName: 'active.mp4', mimeType: 'video/mp4', filePath: started.filePath,
      })).toMatchObject({ ok: false, error: 'invalid_capture_file' });

      // Complete recording cleanly, then deliver.
      const finished = hostApi.finishRecordingStream(started.streamId);
      expect(finished.ok).toBe(true);
      const readHandler = handlers.get(PC_APP_SCREEN_CAPTURE_CHANNELS.readDeliveryFile)!;
      expect(await readHandler({} as PcAppIpcInvokeEventLike, { requestId: 'nonexistent' })).toEqual({
        ok: false,
        error: 'delivery_not_found',
      });

      const deliverPromise = ctrl.deliverCapture({
        kind: 'video',
        mode: 'send_now',
        target,
        fileName: 'sample.mp4',
        mimeType: 'video/mp4',
        filePath: started.filePath,
      });
      expect(dispatchedReq?.requestId).toBeTruthy();

      // Replace file on disk AFTER deliverCapture opened the pinned fd: reads MUST still return original bytes.
      unlinkSync(started.filePath);
      writeFileSync(started.filePath, 'REPLACED_MALICIOUS_BYTES');

      const firstChunk = await readHandler({} as PcAppIpcInvokeEventLike, {
        requestId: dispatchedReq.requestId,
        offset: 0,
        length: 6,
      });
      expect(firstChunk.ok).toBe(true);
      expect(Buffer.from(firstChunk.data).toString('utf8')).toBe('012345');
      expect(firstChunk.eof).toBe(false);
      expect(firstChunk.totalBytes).toBe(16);

      const secondChunk = await readHandler({} as PcAppIpcInvokeEventLike, {
        requestId: dispatchedReq.requestId,
        offset: 6,
        length: 20,
      });
      expect(secondChunk.ok).toBe(true);
      expect(Buffer.from(secondChunk.data).toString('utf8')).toBe('6789abcdef');
      expect(secondChunk.eof).toBe(true);

      // Scope change rejects further reads.
      activeScope = { origin: 'https://im.codes', accountUserId: 'u2', rendererEpoch: 2 };
      expect(await readHandler({} as PcAppIpcInvokeEventLike, { requestId: dispatchedReq.requestId })).toEqual({
        ok: false,
        error: 'scope_changed',
      });

      ctrl.handleDeliveryAck({ requestId: dispatchedReq.requestId, ok: false, error: 'scope_changed' });
      await deliverPromise;
      ctrl.unregisterIpc(ipcMain);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extends pending video delivery timeout via handleDeliveryProgress up to max cap', async () => {
    vi.useFakeTimers();
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-sc-prog-'));
    try {
      let dispatchedReq: any = null;
      let hostApi!: CaptureOverlayHostApi;
      const ctrl = createPcAppScreenCaptureController({
        isTrustedSender: () => true,
        userDataDir: tmpDir,
        getScreenPermissionStatus: () => 'granted',
        sendToRenderer: (_ch, payload) => {
          dispatchedReq = payload;
        },
        overlayFactory: (host) => {
          hostApi = host;
          return {
            openScreenshotOverlay: async () => {},
            openRecordingOverlay: async () => {},
            stopActiveRecording: () => false,
            isRecordingActive: () => false,
            isOverlayOpen: () => false,
            close: () => {},
          };
        },
      });
      await ctrl.startScreenshot();
      const started = hostApi.openRecordingStream('mp4');
      if (!started.ok) throw new Error('expected stream');
      hostApi.appendRecordingChunk(started.streamId, Buffer.from('0123456789'));
      hostApi.finishRecordingStream(started.streamId);

      const target = {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_app_brain',
        label: 'Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
      };
      const deliverPromise = ctrl.deliverCapture({
        kind: 'video',
        mode: 'send_now',
        target,
        fileName: 'big.mp4',
        mimeType: 'video/mp4',
        filePath: started.filePath,
      });

      // Advance 45s with progress heartbeats every 15s (exceeds old 15s fixed timeout).
      vi.advanceTimersByTime(15_000);
      ctrl.handleDeliveryProgress({ requestId: dispatchedReq.requestId, phase: 'uploading', loaded: 30, total: 100 });
      vi.advanceTimersByTime(15_000);
      ctrl.handleDeliveryProgress({ requestId: dispatchedReq.requestId, phase: 'uploading', loaded: 60, total: 100 });
      vi.advanceTimersByTime(15_000);

      ctrl.handleDeliveryAck({ requestId: dispatchedReq.requestId, ok: true });
      expect(await deliverPromise).toEqual({ requestId: dispatchedReq.requestId, ok: true });
    } finally {
      vi.useRealTimers();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('promotes unbound primary capture targets on first null->userId bind without stamping external relays, rejects in-flight unbound deliveries without clipboard fallback, and fails closed on conflicts', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-cap-first-bind-'));
    const copyTextSpy = vi.fn();
    const copyPngSpy = vi.fn();
    const showNotificationSpy = vi.fn();
    let hostApi!: CaptureOverlayHostApi;
    let activeAccount: string | null = null;
    const ctrl = createPcAppScreenCaptureController({
      platform: 'darwin',
      userDataDir: tmpDir,
      isTrustedSender: () => true,
      getScreenPermissionStatus: () => 'granted',
      copyTextToClipboard: copyTextSpy,
      copyPngBufferToClipboard: copyPngSpy,
      showNotification: showNotificationSpy,
      getActiveScope: () => ({
        origin: 'https://relay-a.example',
        accountUserId: activeAccount,
        rendererEpoch: 1,
      }),
      sendToRenderer: () => {},
      overlayFactory: (api) => {
        hostApi = api;
        return {
          openScreenshotOverlay: async () => {},
          openRecordingOverlay: async () => {},
          stopActiveRecording: () => false,
          isRecordingActive: () => false,
          isOverlayOpen: () => false,
          close: () => {},
        };
      },
    });
    try {
      await ctrl.startScreenshot();
      ctrl.syncTargetSessions([
        {
          serverId: 'srv-primary',
          serverName: 'Primary',
          sessionName: 'deck_p',
          label: 'P',
          isSub: false,
          isActive: true,
          state: 'idle',
        },
        {
          serverId: 'srv-ext',
          serverName: 'Ext',
          sessionName: 'deck_e',
          label: 'E',
          isSub: false,
          isActive: false,
          state: 'idle',
          relayOrigin: 'https://relay-b.example',
        },
      ]);

      // Start an in-flight text delivery under the unbound null scope (no ACK sent).
      const preBindDelivery = ctrl.deliverCapture({
        kind: 'text',
        mode: 'send_now',
        target: {
          serverId: 'srv-primary',
          serverName: 'Primary',
          sessionName: 'deck_p',
          label: 'P',
          isSub: false,
          isActive: true,
          state: 'idle',
        },
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'stale-unbound-secret',
      });

      // Also start an in-flight video delivery to verify pinned fd/ref cleanup on bind.
      const rec = hostApi.openRecordingStream('mp4');
      if (!rec.ok) throw new Error('expected recording stream');
      hostApi.appendRecordingChunk(rec.streamId, Buffer.from('0123456789'));
      hostApi.finishRecordingStream(rec.streamId);
      const preBindVideo = ctrl.deliverCapture({
        kind: 'video',
        mode: 'send_now',
        target: {
          serverId: 'srv-primary',
          serverName: 'Primary',
          sessionName: 'deck_p',
          label: 'P',
          isSub: false,
          isActive: true,
          state: 'idle',
        },
        fileName: 'pre.mp4',
        mimeType: 'video/mp4',
        filePath: rec.filePath,
      });

      activeAccount = 'u1';
      ctrl.onPrimaryAccountBound?.('u1');

      // Both pre-bind deliveries MUST settle immediately as scope_changed (NOT timeout, NO clipboard copy, NO notification).
      expect(await preBindDelivery).toMatchObject({ ok: false, error: 'scope_changed' });
      expect(await preBindVideo).toMatchObject({ ok: false, error: 'scope_changed' });
      expect(copyTextSpy).not.toHaveBeenCalled();
      expect(copyPngSpy).not.toHaveBeenCalled();
      expect(showNotificationSpy).not.toHaveBeenCalled();

      // Target list stays intact with primary promoted and external relay untouched.
      expect(hostApi.getTargetSessions()).toEqual([
        expect.objectContaining({ serverId: 'srv-primary', accountUserId: 'u1' }),
        expect.objectContaining({ serverId: 'srv-ext', relayOrigin: 'https://relay-b.example', accountUserId: null }),
      ]);

      // Reset to null scope and seed conflicting explicit primary accountUserId -> MUST fail closed.
      activeAccount = null;
      ctrl.onActiveScopeChanged('account_changed');
      ctrl.syncTargetSessions([
        {
          serverId: 'srv-primary',
          serverName: 'Primary',
          sessionName: 'deck_stale',
          label: 'Stale',
          isSub: false,
          isActive: true,
          state: 'idle',
          accountUserId: 'u-other',
        },
      ]);
      activeAccount = 'u1';
      ctrl.onPrimaryAccountBound?.('u1');
      expect(hostApi.getTargetSessions()).toEqual([]);
    } finally {
      ctrl.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
