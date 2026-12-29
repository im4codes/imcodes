import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BrowserWindow as ElectronBrowserWindow,
  DesktopCapturer as ElectronDesktopCapturer,
  Dialog as ElectronDialog,
  IpcMain as ElectronIpcMain,
  Protocol as ElectronProtocol,
  Screen as ElectronScreen,
  Session as ElectronSession,
} from 'electron';
import type {
  CaptureOverlayControllerLike,
  CaptureOverlayHostApi,
} from './screen-capture.js';
import type {
  PcCaptureCapabilitiesQuery,
  PcCaptureDeliveryRequest,
  PcCaptureTargetSession,
  PcCaptureTranslateCapabilities,
} from './shared-pc-screen-capture.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CAPTURE_OVERLAY_SCHEME = 'imcodes-capture';
export const CAPTURE_OVERLAY_ORIGIN = `${CAPTURE_OVERLAY_SCHEME}://overlay`;
export const CAPTURE_OVERLAY_INDEX_URL = `${CAPTURE_OVERLAY_ORIGIN}/index.html`;
export const CAPTURE_OVERLAY_PARTITION = 'imcodes-capture-overlay';

const OVERLAY_CHANNELS = {
  init: 'imcodes:capture-overlay:init',
  stopCommand: 'imcodes:capture-overlay:stop-command',
  controlCommand: 'imcodes:capture-overlay:control-command',
  close: 'imcodes:capture-overlay:close',
  copyPng: 'imcodes:capture-overlay:copy-png',
  copyText: 'imcodes:capture-overlay:copy-text',
  copyVideo: 'imcodes:capture-overlay:copy-video',
  savePng: 'imcodes:capture-overlay:save-png',
  saveVideo: 'imcodes:capture-overlay:save-video',
  ocr: 'imcodes:capture-overlay:ocr',
  translate: 'imcodes:capture-overlay:translate',
  getCapabilities: 'imcodes:capture-overlay:get-capabilities',
  deliver: 'imcodes:capture-overlay:deliver',
  recordingOpen: 'imcodes:capture-overlay:recording-open',
  recordingChunk: 'imcodes:capture-overlay:recording-chunk',
  recordingFinish: 'imcodes:capture-overlay:recording-finish',
  recordingAbort: 'imcodes:capture-overlay:recording-abort',
  recordingState: 'imcodes:capture-overlay:recording-state',
  setClickThrough: 'imcodes:capture-overlay:set-click-through',
} as const;

export function registerCaptureOverlayScheme(
  protocolModule: Pick<ElectronProtocol, 'registerSchemesAsPrivileged'>,
): void {
  protocolModule.registerSchemesAsPrivileged([
    {
      scheme: CAPTURE_OVERLAY_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: false,
      },
    },
  ]);
}

export interface ElectronOverlayDeps {
  BrowserWindow: typeof ElectronBrowserWindow;
  desktopCapturer: ElectronDesktopCapturer;
  screen: ElectronScreen;
  ipcMain: ElectronIpcMain;
  dialog: ElectronDialog;
  sessionFromPartition?: (partition: string) => ElectronSession;
  preloadPath?: string;
  rendererScriptPath?: string;
}

interface OverlayInitPayload {
  mode: 'screenshot' | 'record';
  displayBounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
  sourceId: string;
  frozenFrameDataUrl: string;
  sessions: PcCaptureTargetSession[];
  capabilities: PcCaptureTranslateCapabilities;
  translateTargetLang: string;
}

export function resolveOverlayRendererScriptPath(explicitPath?: string): string {
  const candidates = [
    explicitPath,
    path.join(THIS_DIR, 'capture-overlay-renderer.js'),
    path.resolve(THIS_DIR, '../../src/capture-overlay-renderer.js'),
  ].filter((c): c is string => Boolean(c));
  const found = candidates.find((c) => existsSync(c));
  return found ?? path.join(THIS_DIR, 'capture-overlay-renderer.js');
}

export function buildOverlayHtml(): string {
  // Self-contained zero-external-request overlay HTML with strict CSP loading the built renderer script.
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob: ${CAPTURE_OVERLAY_SCHEME}:; media-src blob: ${CAPTURE_OVERLAY_SCHEME}:; style-src 'unsafe-inline'; script-src 'self'; connect-src 'none';">
<style>
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; font: 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #f8fafc; }
  #stage { position: fixed; inset: 0; cursor: crosshair; }
  #bg, #annot, #ui { position: fixed; inset: 0; width: 100%; height: 100%; display: block; }
  #size-badge { position: fixed; padding: 2px 6px; border-radius: 4px; background: rgba(15,23,42,.85); font: 600 11px ui-monospace, monospace; pointer-events: none; display: none; }
  #status-banner { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); padding: 8px 14px; border-radius: 8px; background: rgba(15,23,42,.92); color: #f8fafc; font: 600 12px -apple-system, sans-serif; box-shadow: 0 8px 24px rgba(0,0,0,.45); z-index: 60; display: none; max-width: 72vw; text-align: center; }
  #loupe { position: fixed; width: 112px; height: 112px; border-radius: 8px; border: 2px solid #38bdf8; background: #0f172a; pointer-events: none; display: none; overflow: hidden; }
  .bar { position: fixed; display: none; align-items: center; gap: 4px; padding: 6px 8px; border-radius: 10px; background: rgba(15,23,42,.92); border: 1px solid rgba(148,163,184,.3); box-shadow: 0 10px 28px rgba(0,0,0,.45); backdrop-filter: blur(10px); z-index: 20; flex-wrap: nowrap; }
  .btn { border: 1px solid transparent; background: rgba(51,65,85,.65); color: #f8fafc; border-radius: 6px; padding: 5px 8px; font-size: 12px; cursor: pointer; white-space: nowrap; }
  .btn:hover { background: rgba(71,85,105,.9); }
  .btn.active { background: #2563eb; border-color: #60a5fa; }
  .btn.primary { background: #2563eb; }
  .btn.danger { background: #dc2626; }
  .sep { width: 1px; height: 18px; background: rgba(148,163,184,.3); margin: 0 2px; }
  .swatch { width: 16px; height: 16px; border-radius: 50%; border: 2px solid rgba(255,255,255,.35); cursor: pointer; padding: 0; }
  .swatch.active { border-color: #38bdf8; transform: scale(1.15); }
  .panel { position: fixed; display: none; flex-direction: column; gap: 8px; width: 340px; max-height: 360px; padding: 10px; border-radius: 10px; background: rgba(15,23,42,.95); border: 1px solid rgba(148,163,184,.35); box-shadow: 0 12px 32px rgba(0,0,0,.5); z-index: 30; }
  .panel textarea, .panel input[type=text] { width: 100%; border-radius: 6px; border: 1px solid rgba(148,163,184,.35); background: rgba(30,41,59,.9); color: #f8fafc; padding: 6px 8px; font: 12px inherit; user-select: text; -webkit-user-select: text; }
  .panel textarea { min-height: 88px; resize: vertical; }
  .row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .session-list { max-height: 180px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
  .session-item { display: flex; justify-content: space-between; align-items: center; padding: 6px 8px; border-radius: 6px; background: rgba(30,41,59,.8); cursor: pointer; border: 1px solid transparent; }
  .session-item:hover { border-color: #60a5fa; }
  .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; margin-right: 6px; background: #22c55e; }
  #rec-bar { position: fixed; display: none; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 999px; background: rgba(15,23,42,.94); border: 1px solid rgba(248,113,113,.6); z-index: 40; }
  #rec-border { position: fixed; display: none; border: 2px dashed rgba(239,68,68,.95); pointer-events: none; z-index: 15; }
  #rec-preview { width: 420px; max-height: 460px; }
  #rec-video { width: 100%; max-height: 220px; border-radius: 6px; background: #000; }
  #text-editor { position: fixed; display: none; z-index: 35; min-width: 120px; background: rgba(15,23,42,.85); color: #fff; border: 1px solid #38bdf8; border-radius: 4px; padding: 2px 6px; font: 600 16px sans-serif; outline: none; user-select: text; -webkit-user-select: text; }
</style>
</head>
<body>
<div id="stage">
  <canvas id="bg"></canvas>
  <canvas id="annot"></canvas>
  <canvas id="ui"></canvas>
  <canvas id="loupe" width="112" height="112"></canvas>
  <div id="size-badge"></div>
  <div id="status-banner"></div>
  <div id="rec-border"></div>
  <input id="text-editor" type="text" placeholder="Text..." />

  <div id="toolbar" class="bar">
    <button class="btn active" data-tool="rect" title="Rectangle">▭</button>
    <button class="btn" data-tool="ellipse" title="Ellipse">◯</button>
    <button class="btn" data-tool="arrow" title="Arrow">↗</button>
    <button class="btn" data-tool="freehand" title="Pen">✎</button>
    <button class="btn" data-tool="highlighter" title="Highlighter">🖍</button>
    <button class="btn" data-tool="text" title="Text">T</button>
    <button class="btn" data-tool="mosaic" title="Mosaic">▦</button>
    <button class="btn" data-tool="step" title="Step">①</button>
    <div class="sep"></div>
    <div id="swatches" class="row"></div>
    <button class="btn" id="width-btn" title="Stroke width">•</button>
    <div class="sep"></div>
    <button class="btn" id="undo-btn" title="Undo">↩</button>
    <button class="btn" id="redo-btn" title="Redo">↪</button>
    <button class="btn" id="clear-btn" title="Clear">⌫</button>
    <div class="sep"></div>
    <button class="btn" id="ocr-btn">OCR</button>
    <button class="btn" id="copy-btn">Copy</button>
    <button class="btn" id="save-btn">Save</button>
    <button class="btn primary" id="send-active-btn">Send AI</button>
    <button class="btn" id="send-pick-btn">▾</button>
    <button class="btn danger" id="cancel-btn">✕</button>
  </div>

  <div id="rec-setup-bar" class="bar">
    <label style="display:flex;align-items:center;gap:4px;font-size:12px;"><input id="rec-mic" type="checkbox" />Mic</label>
    <button class="btn danger" id="rec-start-btn">● Start</button>
    <button class="btn" id="rec-cancel-btn">Cancel</button>
  </div>

  <div id="rec-bar">
    <span id="rec-dot" style="color:#ef4444;">●</span>
    <span id="rec-timer" style="font:600 12px ui-monospace,monospace;">00:00</span>
    <button class="btn" id="rec-pause-btn">Pause</button>
    <button class="btn danger" id="rec-stop-btn">Stop</button>
    <button class="btn" id="rec-abort-btn">Cancel</button>
  </div>

  <div id="ocr-panel" class="panel">
    <div class="row" style="justify-content:space-between;">
      <strong>OCR</strong>
      <button class="btn" id="ocr-close-btn">✕</button>
    </div>
    <textarea id="ocr-text" placeholder="Recognizing..."></textarea>
    <div id="tr-wrap" style="display:none;flex-direction:column;gap:4px;">
      <strong style="font-size:11px;color:#94a3b8;">Translation</strong>
      <textarea id="tr-text" readonly></textarea>
    </div>
    <div class="row">
      <button class="btn" id="ocr-copy-btn">Copy text</button>
      <button class="btn" id="ocr-translate-btn" style="display:none;">Translate</button>
      <button class="btn primary" id="ocr-send-btn">Send text to AI</button>
      <button class="btn" id="ocr-pick-btn" title="Choose another session">▾</button>
    </div>
  </div>

  <div id="session-panel" class="panel">
    <div class="row" style="justify-content:space-between;">
      <strong>Send to AI session</strong>
      <button class="btn" id="session-close-btn">✕</button>
    </div>
    <input id="session-search" type="text" placeholder="Search sessions..." />
    <input id="caption-input" type="text" placeholder="Optional caption..." />
    <div class="row">
      <label><input type="radio" name="dmode" value="attach" checked />Attach</label>
      <label><input type="radio" name="dmode" value="send_now" />Send now</label>
    </div>
    <div id="session-list" class="session-list"></div>
  </div>

  <div id="rec-preview" class="panel">
    <div class="row" style="justify-content:space-between;">
      <strong id="rec-meta">Recording</strong>
      <button class="btn" id="rec-preview-close">✕</button>
    </div>
    <video id="rec-video" controls></video>
    <div class="row">
      <button class="btn" id="rec-copy-btn">Copy video</button>
      <button class="btn" id="rec-save-btn">Save</button>
      <button class="btn primary" id="rec-send-active-btn">Send AI</button>
      <button class="btn" id="rec-send-pick-btn">▾</button>
    </div>
  </div>
</div>
<script src="/capture-overlay-renderer.js"></script>
</body>
</html>`;
}

function buildRangeVideoResponse(filePath: string, rangeHeader: string | null): Response {
  const size = statSync(filePath).size;
  const contentType = filePath.toLowerCase().endsWith('.webm') ? 'video/webm' : 'video/mp4';
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/u.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(size - 1, Number(match[2])) : Math.max(0, size - 1);
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < size) {
        const chunkLen = end - start + 1;
        const stream = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream<Uint8Array>;
        return new Response(stream, {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${start}-${end}/${size}`,
            'Content-Length': String(chunkLen),
            'Cache-Control': 'no-store',
          },
        });
      }
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${size}` },
      });
    }
  }
  const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(size),
      'Cache-Control': 'no-store',
    },
  });
}

export function createElectronCaptureOverlayController(
  host: CaptureOverlayHostApi,
  deps: ElectronOverlayDeps,
): CaptureOverlayControllerLike {
  const preloadPath = deps.preloadPath ?? path.join(THIS_DIR, 'capture-overlay-preload.cjs');
  const rendererScriptPath = resolveOverlayRendererScriptPath(deps.rendererScriptPath);
  let win: ElectronBrowserWindow | null = null;
  let recordingActive = false;
  let recordingPaused = false;
  let allowMicPermission = false;
  let allowDisplayCapturePermission = false;
  let ipcWired = false;
  let sessionConfigured = false;
  let openGeneration = 0;
  let activeStreamId: string | null = null;
  let completedVideoPath: string | null = null;
  let activePreviewToken: string | null = null;
  let activePreviewPath: string | null = null;

  const isOverlaySender = (sender: unknown): boolean => Boolean(win && !win.isDestroyed() && win.webContents === sender);

  const isOverlayTopFrameUrl = (rawUrl: string | undefined): boolean => {
    if (!rawUrl) return false;
    return rawUrl === CAPTURE_OVERLAY_INDEX_URL || rawUrl.startsWith(`${CAPTURE_OVERLAY_ORIGIN}/`);
  };

  const ensureOverlaySession = (): ElectronSession | null => {
    if (!deps.sessionFromPartition) return null;
    const overlaySession = deps.sessionFromPartition(CAPTURE_OVERLAY_PARTITION);
    if (sessionConfigured) return overlaySession;
    sessionConfigured = true;

    overlaySession.protocol.handle(CAPTURE_OVERLAY_SCHEME, (request) => {
      let parsed: URL;
      try {
        parsed = new URL(request.url);
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      if (parsed.hostname === 'overlay') {
        if (parsed.pathname === '/index.html' || parsed.pathname === '/') {
          return new Response(buildOverlayHtml(), {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          });
        }
        if (parsed.pathname === '/capture-overlay-renderer.js') {
          try {
            const script = readFileSync(rendererScriptPath, 'utf8');
            return new Response(script, {
              status: 200,
              headers: {
                'Content-Type': 'application/javascript; charset=utf-8',
                'Cache-Control': 'no-store',
              },
            });
          } catch {
            return new Response('Renderer script missing', { status: 404 });
          }
        }
        return new Response('Not found', { status: 404 });
      }
      if (parsed.hostname === 'preview') {
        const token = parsed.pathname.replace(/^\/+/u, '');
        if (!token || !activePreviewToken || token !== activePreviewToken || !activePreviewPath || !existsSync(activePreviewPath)) {
          return new Response('Forbidden', { status: 403 });
        }
        return buildRangeVideoResponse(activePreviewPath, request.headers.get('range'));
      }
      return new Response('Not found', { status: 404 });
    });

    const isAllowedOverlayMedia = (wc: unknown, requestingUrl: string | undefined, mediaTypes?: string[]): boolean => {
      if (!isOverlaySender(wc) || !isOverlayTopFrameUrl(requestingUrl)) return false;
      if (Array.isArray(mediaTypes) && mediaTypes.includes('audio') && !allowMicPermission) {
        return false;
      }
      return true;
    };

    const isAllowedOverlayPermission = (
      wc: unknown,
      permission: string,
      requestingUrl: string | undefined,
      mediaTypes?: string[],
    ): boolean => {
      // Electron 45 reports getUserMedia({ video: { mandatory: { chromeMediaSource: 'desktop' } } })
      // as 'display-capture' instead of 'media'.
      if (permission === 'display-capture') {
        return isOverlaySender(wc) && isOverlayTopFrameUrl(requestingUrl) && allowDisplayCapturePermission;
      }
      if (permission === 'media') {
        return isAllowedOverlayMedia(wc, requestingUrl, mediaTypes);
      }
      return false;
    };

    overlaySession.setPermissionRequestHandler((wc, permission, callback, details) => {
      const reqUrl = details?.requestingUrl || (win && !win.isDestroyed() ? win.webContents.getURL() : '');
      const mediaTypes = (details as { mediaTypes?: string[] } | undefined)?.mediaTypes;
      callback(isAllowedOverlayPermission(wc, permission, reqUrl, mediaTypes));
    });

    overlaySession.setPermissionCheckHandler?.((wc, permission, requestingOrigin, details) => {
      const reqUrl = requestingOrigin || (win && !win.isDestroyed() ? win.webContents.getURL() : '');
      const mediaType = (details as { mediaType?: string } | undefined)?.mediaType;
      return isAllowedOverlayPermission(wc, permission, reqUrl, mediaType ? [mediaType] : undefined);
    });

    return overlaySession;
  };

  const wireIpc = (): void => {
    if (ipcWired) return;
    ipcWired = true;
    const { ipcMain } = deps;
    ipcMain.handle(OVERLAY_CHANNELS.close, (ev) => {
      if (!isOverlaySender(ev.sender)) return;
      close();
    });
    ipcMain.handle(OVERLAY_CHANNELS.copyPng, async (ev, pngBase64: string) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      return host.copyPng(String(pngBase64 ?? ''));
    });
    ipcMain.handle(OVERLAY_CHANNELS.copyText, async (ev, text: string) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      return host.copyText(String(text ?? ''));
    });
    ipcMain.handle(OVERLAY_CHANNELS.copyVideo, async (ev, payload: { filePath?: string }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      return host.copyVideo(String(payload?.filePath ?? ''));
    });
    ipcMain.handle(OVERLAY_CHANNELS.savePng, async (ev, payload: { pngBase64?: string; defaultName?: string }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      const buf = Buffer.from(String(payload?.pngBase64 ?? ''), 'base64');
      if (!buf.byteLength) return { ok: false, error: 'empty_image' };
      const res = await deps.dialog.showSaveDialog({
        defaultPath: payload?.defaultName || `screenshot-${Date.now()}.png`,
        filters: [{ name: 'PNG Image', extensions: ['png'] }],
      });
      if (res.canceled || !res.filePath) return { ok: false, error: 'cancelled' };
      try {
        writeFileSync(res.filePath, buf);
        return { ok: true, savedPath: res.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'save_failed' };
      }
    });
    ipcMain.handle(OVERLAY_CHANNELS.saveVideo, async (ev, payload: { filePath?: string; defaultName?: string }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      const src = String(payload?.filePath ?? '');
      if (!src) return { ok: false, error: 'missing_path' };
      const ext = src.endsWith('.webm') ? 'webm' : 'mp4';
      const res = await deps.dialog.showSaveDialog({
        defaultPath: payload?.defaultName || `recording-${Date.now()}.${ext}`,
        filters: [{ name: 'Video', extensions: [ext] }],
      });
      if (res.canceled || !res.filePath) return { ok: false, error: 'cancelled' };
      const copyRes = host.saveCaptureFileTo(src, res.filePath);
      if (!copyRes.ok) return { ok: false, error: copyRes.error };
      return { ok: true, savedPath: res.filePath };
    });
    ipcMain.handle(OVERLAY_CHANNELS.ocr, async (ev, payload: { pngBase64?: string }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, text: '', hits: [], engine: 'none', error: 'untrusted' };
      return host.recognizePng(String(payload?.pngBase64 ?? ''));
    });
    ipcMain.handle(OVERLAY_CHANNELS.translate, async (ev, payload: { text?: string; targetLang?: string }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, targetLang: 'zh-Hans', error: 'untrusted' };
      return host.translateText(String(payload?.text ?? ''), payload?.targetLang);
    });
    ipcMain.handle(OVERLAY_CHANNELS.getCapabilities, async (ev, query?: PcCaptureCapabilitiesQuery) => {
      if (!isOverlaySender(ev.sender)) return null;
      return host.getCapabilities(query);
    });
    ipcMain.handle(OVERLAY_CHANNELS.deliver, async (ev, req: Omit<PcCaptureDeliveryRequest, 'requestId'>) => {
      if (!isOverlaySender(ev.sender)) return { requestId: '', ok: false, error: 'untrusted' };
      return host.deliverCapture(req);
    });
    ipcMain.handle(OVERLAY_CHANNELS.recordingOpen, (ev, payload: { ext?: 'mp4' | 'webm' }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      // Refuse overwriting an unclosed active recording stream so previous fd/file can never leak.
      if (activeStreamId) {
        return { ok: false, error: 'recording_stream_already_active' };
      }
      const opened = host.openRecordingStream(payload?.ext === 'webm' ? 'webm' : 'mp4');
      if (opened.ok) activeStreamId = opened.streamId;
      return opened;
    });
    ipcMain.handle(OVERLAY_CHANNELS.recordingChunk, (ev, payload: { streamId?: string; bytes?: Uint8Array }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, bytesWritten: 0, error: 'untrusted' };
      return host.appendRecordingChunk(String(payload?.streamId ?? ''), payload?.bytes ?? new Uint8Array());
    });
    ipcMain.handle(OVERLAY_CHANNELS.recordingFinish, (ev, payload: { streamId?: string }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      const id = String(payload?.streamId ?? '');
      if (activeStreamId === id) activeStreamId = null;
      const fin = host.finishRecordingStream(id);
      if (fin.ok && fin.filePath) {
        if (completedVideoPath && completedVideoPath !== fin.filePath) {
          host.releaseTempCapture(completedVideoPath);
        }
        completedVideoPath = fin.filePath;
        activePreviewToken = randomUUID();
        activePreviewPath = fin.filePath;
        return {
          ...fin,
          previewUrl: `${CAPTURE_OVERLAY_SCHEME}://preview/${activePreviewToken}`,
        };
      }
      return fin;
    });
    ipcMain.handle(OVERLAY_CHANNELS.recordingAbort, (ev, payload: { streamId?: string }) => {
      if (!isOverlaySender(ev.sender)) return;
      const id = String(payload?.streamId ?? '');
      if (activeStreamId === id) activeStreamId = null;
      host.abortRecordingStream(id);
    });
    ipcMain.handle(OVERLAY_CHANNELS.recordingState, (ev, payload: { active?: boolean; paused?: boolean; allowMic?: boolean; allowDisplay?: boolean; insideCrop?: boolean }) => {
      if (!isOverlaySender(ev.sender)) return;
      recordingActive = Boolean(payload?.active);
      recordingPaused = recordingActive && Boolean(payload?.paused);
      allowMicPermission = Boolean(payload?.allowMic);
      allowDisplayCapturePermission = Boolean(payload?.allowDisplay || payload?.active);
      if (win && !win.isDestroyed()) {
        win.setContentProtection?.(recordingActive);
      }
      host.onOverlayStateChanged();
    });
    ipcMain.handle(OVERLAY_CHANNELS.setClickThrough, (ev, payload: { ignore?: boolean }) => {
      if (!isOverlaySender(ev.sender) || !win || win.isDestroyed()) return;
      win.setIgnoreMouseEvents(Boolean(payload?.ignore), { forward: true });
    });
  };

  const cleanupWindowState = (): void => {
    recordingActive = false;
    recordingPaused = false;
    allowMicPermission = false;
    allowDisplayCapturePermission = false;
    activePreviewToken = null;
    activePreviewPath = null;
    if (activeStreamId) {
      host.abortRecordingStream(activeStreamId);
      activeStreamId = null;
    }
    if (completedVideoPath) {
      host.releaseTempCapture(completedVideoPath);
      completedVideoPath = null;
    }
  };

  const close = (): void => {
    openGeneration += 1;
    const active = win;
    win = null;
    cleanupWindowState();
    if (active && !active.isDestroyed()) {
      active.destroy();
    }
    host.onOverlayStateChanged();
  };

  const open = async (mode: 'screenshot' | 'record'): Promise<void> => {
    close();
    const myGen = ++openGeneration;
    wireIpc();
    ensureOverlaySession();

    const display = deps.screen.getDisplayNearestPoint(deps.screen.getCursorScreenPoint());
    const { bounds, scaleFactor } = display;
    const sources = await deps.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.max(1, Math.round(bounds.width * scaleFactor)),
        height: Math.max(1, Math.round(bounds.height * scaleFactor)),
      },
    });
    if (myGen !== openGeneration) return;

    // Strictly match the target display ID; never silently substitute another monitor's source.
    const source = sources.find((s) => String(s.display_id) === String(display.id));
    if (!source) {
      throw new Error('display_source_not_found');
    }
    const frozenFrameDataUrl = source.thumbnail.toDataURL();
    const capabilities = await host.getCapabilities({
      targetLang: host.getConfig().translateTargetLang,
    });
    if (myGen !== openGeneration) return;

    const initPayload: OverlayInitPayload = {
      mode,
      displayBounds: bounds,
      scaleFactor,
      sourceId: source.id,
      frozenFrameDataUrl,
      sessions: host.getTargetSessions(),
      capabilities,
      translateTargetLang: host.getConfig().translateTargetLang,
    };

    const overlayWin = new deps.BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      fullscreenable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        partition: CAPTURE_OVERLAY_PARTITION,
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });
    if (myGen !== openGeneration) {
      if (!overlayWin.isDestroyed()) overlayWin.destroy();
      return;
    }
    win = overlayWin;
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
    overlayWin.on('closed', () => {
      if (win === overlayWin) {
        win = null;
        cleanupWindowState();
        host.onOverlayStateChanged();
      }
    });
    overlayWin.webContents.once('did-finish-load', () => {
      if (myGen === openGeneration && win === overlayWin && !overlayWin.isDestroyed()) {
        overlayWin.webContents.send(OVERLAY_CHANNELS.init, initPayload);
        overlayWin.show();
        overlayWin.focus();
      }
    });
    const loadUrl = deps.sessionFromPartition
      ? CAPTURE_OVERLAY_INDEX_URL
      : `data:text/html;charset=utf-8,${encodeURIComponent(buildOverlayHtml())}`;
    await overlayWin.loadURL(loadUrl);
    host.onOverlayStateChanged();
  };

  const sendControlCommand = (action: 'pause' | 'resume' | 'toggle_pause' | 'stop' | 'abort'): boolean => {
    if (!recordingActive || !win || win.isDestroyed()) return false;
    win.webContents.send(OVERLAY_CHANNELS.controlCommand, action);
    return true;
  };

  return {
    openScreenshotOverlay: () => open('screenshot'),
    openRecordingOverlay: () => open('record'),
    stopActiveRecording: () => {
      if (!recordingActive || !win || win.isDestroyed()) return false;
      win.webContents.send(OVERLAY_CHANNELS.stopCommand);
      return true;
    },
    pauseActiveRecording: () => sendControlCommand('pause'),
    resumeActiveRecording: () => sendControlCommand('resume'),
    togglePauseActiveRecording: () => sendControlCommand('toggle_pause'),
    abortActiveRecording: () => sendControlCommand('abort'),
    isRecordingActive: () => recordingActive,
    isRecordingPaused: () => recordingPaused,
    isOverlayOpen: () => Boolean(win && !win.isDestroyed()),
    close,
  };
}
