import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BrowserWindow as ElectronBrowserWindow,
  DesktopCapturer as ElectronDesktopCapturer,
  Dialog as ElectronDialog,
  IpcMain as ElectronIpcMain,
  Screen as ElectronScreen,
} from 'electron';
import type {
  CaptureOverlayControllerLike,
  CaptureOverlayHostApi,
} from './screen-capture.js';
import type {
  PcCaptureDeliveryRequest,
  PcCaptureTargetSession,
  PcCaptureTranslateCapabilities,
} from './shared-pc-screen-capture.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const OVERLAY_CHANNELS = {
  init: 'imcodes:capture-overlay:init',
  stopCommand: 'imcodes:capture-overlay:stop-command',
  close: 'imcodes:capture-overlay:close',
  copyPng: 'imcodes:capture-overlay:copy-png',
  copyText: 'imcodes:capture-overlay:copy-text',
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

export interface ElectronOverlayDeps {
  BrowserWindow: typeof ElectronBrowserWindow;
  desktopCapturer: ElectronDesktopCapturer;
  screen: ElectronScreen;
  ipcMain: ElectronIpcMain;
  dialog: ElectronDialog;
  preloadPath?: string;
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

function buildOverlayHtml(): string {
  // Self-contained zero-external-request overlay HTML with strict CSP.
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; media-src blob: file:; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; font: 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #f8fafc; }
  #stage { position: fixed; inset: 0; cursor: crosshair; }
  #bg, #annot, #ui { position: fixed; inset: 0; width: 100%; height: 100%; display: block; }
  #size-badge { position: fixed; padding: 2px 6px; border-radius: 4px; background: rgba(15,23,42,.85); font: 600 11px ui-monospace, monospace; pointer-events: none; display: none; }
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
  #rec-bar { position: fixed; top: 18px; left: 50%; transform: translateX(-50%); display: none; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 999px; background: rgba(15,23,42,.94); border: 1px solid rgba(248,113,113,.6); z-index: 40; }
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
      <button class="btn" id="rec-copy-btn">Copy path</button>
      <button class="btn" id="rec-save-btn">Save</button>
      <button class="btn primary" id="rec-send-active-btn">Send AI</button>
      <button class="btn" id="rec-send-pick-btn">▾</button>
    </div>
  </div>
</div>
<script>
(() => {
  const api = window.__IMCODES_CAPTURE_OVERLAY__;
  const COLORS = ['#ef4444','#f97316','#eab308','#22c55e','#3b82f6','#a855f7','#ffffff','#111827'];
  const WIDTHS = [2, 4, 7];
  const bg = document.getElementById('bg'), bgCtx = bg.getContext('2d');
  const annot = document.getElementById('annot'), annotCtx = annot.getContext('2d');
  const ui = document.getElementById('ui'), uiCtx = ui.getContext('2d');
  const loupe = document.getElementById('loupe'), loupeCtx = loupe.getContext('2d');
  const sizeBadge = document.getElementById('size-badge');
  const toolbar = document.getElementById('toolbar');
  const recSetupBar = document.getElementById('rec-setup-bar');
  const recBar = document.getElementById('rec-bar');
  const recBorder = document.getElementById('rec-border');
  const ocrPanel = document.getElementById('ocr-panel');
  const sessionPanel = document.getElementById('session-panel');
  const recPreview = document.getElementById('rec-preview');
  const textEditor = document.getElementById('text-editor');

  let initData = null, frozenImg = null;
  let W = window.innerWidth, H = window.innerHeight, DPR = window.devicePixelRatio || 1;
  let sel = null, dragMode = null, dragStart = null;
  let tool = 'rect', color = COLORS[0], widthIdx = 1;
  let shapes = [], undoStack = [], redoStack = [], draftShape = null;
  let pendingDeliverKind = 'image', pendingVideoPath = null, pendingVideoMime = 'video/mp4';
  let recStreamId = null, recRecorder = null, recMedia = null, recTimerHandle = null, recStartMs = 0, recPaused = false, recRaf = null;
  let recBytes = 0, recDurationSec = 0, recPreviewUrl = null;

  function resizeCanvases() {
    W = window.innerWidth; H = window.innerHeight;
    for (const c of [bg, annot, ui]) {
      c.width = Math.round(W * DPR); c.height = Math.round(H * DPR);
      c.style.width = W + 'px'; c.style.height = H + 'px';
      const ctx = c.getContext('2d');
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    }
  }

  function renderSwatches() {
    const host = document.getElementById('swatches');
    host.innerHTML = '';
    for (const c of COLORS) {
      const b = document.createElement('button');
      b.className = 'swatch' + (c === color ? ' active' : '');
      b.style.background = c;
      b.onclick = () => { color = c; renderSwatches(); };
      host.appendChild(b);
    }
  }

  function getActiveSession() {
    const list = initData?.sessions || [];
    return list.find(s => s.isActive) || list[0] || null;
  }

  function drawBg() {
    bgCtx.clearRect(0, 0, W, H);
    if (frozenImg) bgCtx.drawImage(frozenImg, 0, 0, W, H);
  }

  function drawShape(ctx, s, mosaicSource) {
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineWidth = s.width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (s.tool === 'rect') {
      ctx.strokeRect(s.x1, s.y1, s.x2 - s.x1, s.y2 - s.y1);
    } else if (s.tool === 'ellipse') {
      const rx = Math.abs(s.x2 - s.x1) / 2, ry = Math.abs(s.y2 - s.y1) / 2;
      ctx.beginPath(); ctx.ellipse((s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();
    } else if (s.tool === 'arrow') {
      const dx = s.x2 - s.x1, dy = s.y2 - s.y1, ang = Math.atan2(dy, dx), len = Math.max(10, s.width * 3.2);
      ctx.beginPath(); ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s.x2, s.y2);
      ctx.lineTo(s.x2 - len * Math.cos(ang - Math.PI / 6), s.y2 - len * Math.sin(ang - Math.PI / 6));
      ctx.lineTo(s.x2 - len * Math.cos(ang + Math.PI / 6), s.y2 - len * Math.sin(ang + Math.PI / 6));
      ctx.closePath(); ctx.fill();
    } else if (s.tool === 'freehand' || s.tool === 'highlighter') {
      if (s.tool === 'highlighter') { ctx.globalAlpha = 0.35; ctx.lineWidth = s.width * 4; }
      const pts = s.points || [];
      if (pts.length > 0) {
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
      }
    } else if (s.tool === 'text' && s.text) {
      ctx.font = '600 ' + (14 + s.width * 2) + 'px -apple-system, sans-serif';
      ctx.fillText(s.text, s.x1, s.y1);
    } else if (s.tool === 'step') {
      ctx.beginPath(); ctx.arc(s.x1, s.y1, 13, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = s.color === '#ffffff' ? '#111827' : '#ffffff';
      ctx.font = '700 13px -apple-system, sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(s.stepNumber || 1), s.x1, s.y1 + 0.5);
    } else if (s.tool === 'mosaic' && mosaicSource) {
      const rx = Math.min(s.x1, s.x2), ry = Math.min(s.y1, s.y2);
      const rw = Math.max(1, Math.abs(s.x2 - s.x1)), rh = Math.max(1, Math.abs(s.y2 - s.y1));
      const blk = Math.max(8, s.width * 3);
      const sx = Math.max(0, Math.round(rx * DPR)), sy = Math.max(0, Math.round(ry * DPR));
      const sw = Math.max(1, Math.round(rw * DPR)), sh = Math.max(1, Math.round(rh * DPR));
      const tw = Math.max(1, Math.round(rw / blk)), th = Math.max(1, Math.round(rh / blk));
      const tmp = document.createElement('canvas'); tmp.width = tw; tmp.height = th;
      const tctx = tmp.getContext('2d'); tctx.imageSmoothingEnabled = false;
      tctx.drawImage(mosaicSource, sx, sy, sw, sh, 0, 0, tw, th);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, tw, th, rx, ry, rw, rh);
    }
    ctx.restore();
  }

  function redraw() {
    annotCtx.clearRect(0, 0, W, H);
    for (const s of shapes) drawShape(annotCtx, s, bg);
    if (draftShape) drawShape(annotCtx, draftShape, bg);

    uiCtx.clearRect(0, 0, W, H);
    uiCtx.fillStyle = 'rgba(0,0,0,0.42)';
    uiCtx.fillRect(0, 0, W, H);
    if (sel) {
      uiCtx.clearRect(sel.x, sel.y, sel.w, sel.h);
      uiCtx.strokeStyle = '#38bdf8'; uiCtx.lineWidth = 1.5;
      uiCtx.strokeRect(sel.x, sel.y, sel.w, sel.h);
      sizeBadge.style.display = 'block';
      sizeBadge.textContent = Math.round(sel.w * DPR) + ' × ' + Math.round(sel.h * DPR);
      sizeBadge.style.left = Math.max(8, sel.x) + 'px';
      sizeBadge.style.top = (sel.y > 26 ? sel.y - 24 : sel.y + 6) + 'px';
    } else {
      sizeBadge.style.display = 'none';
    }
  }

  function placeBar(el, r) {
    el.style.display = 'flex';
    const bw = el.offsetWidth || 420, bh = el.offsetHeight || 40;
    const left = Math.min(Math.max(8, r.x + r.w - bw), Math.max(8, W - bw - 8));
    let top = r.y + r.h + 8;
    if (top + bh > H - 8) top = r.y - bh - 8 >= 8 ? r.y - bh - 8 : Math.max(8, H - bh - 8);
    el.style.left = left + 'px'; el.style.top = top + 'px';
  }

  function exportCroppedPngBase64() {
    if (!sel || !frozenImg) return '';
    const scaleX = frozenImg.naturalWidth / Math.max(1, W);
    const scaleY = frozenImg.naturalHeight / Math.max(1, H);
    const sx = Math.max(0, Math.min(frozenImg.naturalWidth - 1, Math.floor(sel.x * scaleX)));
    const sy = Math.max(0, Math.min(frozenImg.naturalHeight - 1, Math.floor(sel.y * scaleY)));
    const sw = Math.max(1, Math.min(frozenImg.naturalWidth - sx, Math.ceil(sel.w * scaleX)));
    const sh = Math.max(1, Math.min(frozenImg.naturalHeight - sy, Math.ceil(sel.h * scaleY)));
    const out = document.createElement('canvas');
    out.width = sw; out.height = sh;
    const ctx = out.getContext('2d');
    ctx.drawImage(frozenImg, sx, sy, sw, sh, 0, 0, sw, sh);
    ctx.drawImage(annot, sel.x * DPR, sel.y * DPR, sel.w * DPR, sel.h * DPR, 0, 0, sw, sh);
    return out.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  }

  function getDeliverMode() {
    const el = document.querySelector('input[name="dmode"]:checked');
    return el && el.value === 'send_now' ? 'send_now' : 'attach';
  }

  async function doDeliver(target, kind) {
    if (!target) return;
    const caption = document.getElementById('caption-input').value || undefined;
    const mode = getDeliverMode();
    if (kind === 'image') {
      const b64 = exportCroppedPngBase64();
      if (!b64) return;
      await api.deliver({ kind: 'image', mode, target, fileName: 'screenshot-' + Date.now() + '.png', mimeType: 'image/png', bytesBase64: b64, caption, focusMainWindow: true });
    } else if (kind === 'text') {
      const text = document.getElementById('ocr-text').value;
      if (!text.trim()) return;
      await api.deliver({ kind: 'text', mode, target, fileName: 'ocr-' + Date.now() + '.txt', mimeType: 'text/plain', text, caption, focusMainWindow: true });
    } else if (kind === 'video' && pendingVideoPath) {
      const ext = pendingVideoMime.includes('mp4') ? 'mp4' : 'webm';
      await api.deliver({ kind: 'video', mode, target, fileName: 'recording-' + Date.now() + '.' + ext, mimeType: pendingVideoMime, filePath: pendingVideoPath, caption, focusMainWindow: true });
    }
    api.close();
  }

  function openSessionPicker(kind) {
    pendingDeliverKind = kind;
    sessionPanel.style.display = 'flex';
    sessionPanel.style.left = Math.max(12, W / 2 - 170) + 'px';
    sessionPanel.style.top = Math.max(12, H / 2 - 160) + 'px';
    renderSessionList();
    document.getElementById('session-search').focus();
  }

  function renderSessionList() {
    const q = (document.getElementById('session-search').value || '').trim().toLowerCase();
    const list = (initData?.sessions || []).slice().sort((a, b) => Number(b.isActive) - Number(a.isActive));
    const host = document.getElementById('session-list');
    host.innerHTML = '';
    for (const s of list) {
      const hay = (s.serverName + ' ' + s.label + ' ' + s.sessionName).toLowerCase();
      if (q && !hay.includes(q)) continue;
      const item = document.createElement('div');
      item.className = 'session-item';
      item.innerHTML = '<span><span class="dot" style="background:' + (s.state === 'idle' || s.state === 'running' ? '#22c55e' : '#94a3b8') + '"></span>' +
        escapeHtml(s.label || s.sessionName) + (s.isSub ? ' [sub]' : '') + (s.isActive ? ' ★' : '') + '</span>' +
        '<span style="color:#94a3b8;font-size:11px;">' + escapeHtml(s.serverName || '') + '</span>';
      item.onclick = () => void doDeliver(s, pendingDeliverKind);
      host.appendChild(item);
    }
    if (!host.children.length) {
      host.innerHTML = '<div style="color:#94a3b8;padding:6px;">No sessions available</div>';
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  ui.addEventListener('mousedown', (e) => {
    if (e.button === 2) { api.close(); return; }
    if (!initData || recRecorder) return;
    if (!sel) {
      dragMode = 'select'; dragStart = { x: e.clientX, y: e.clientY };
      sel = { x: e.clientX, y: e.clientY, w: 0, h: 0 };
      return;
    }
    if (initData.mode === 'screenshot') {
      if (tool === 'text') {
        textEditor.style.display = 'block';
        textEditor.style.left = e.clientX + 'px'; textEditor.style.top = e.clientY + 'px';
        textEditor.value = '';
        textEditor.dataset.x = String(e.clientX); textEditor.dataset.y = String(e.clientY);
        textEditor.focus();
        return;
      }
      if (tool === 'step') {
        const nextNum = shapes.filter(s => s.tool === 'step').reduce((m, s) => Math.max(m, s.stepNumber || 0), 0) + 1;
        undoStack.push(shapes.slice());
        shapes.push({ tool: 'step', color, width: WIDTHS[widthIdx], x1: e.clientX, y1: e.clientY, stepNumber: nextNum });
        redoStack = []; redraw();
        return;
      }
      dragMode = 'draw'; dragStart = { x: e.clientX, y: e.clientY };
      draftShape = { tool, color, width: WIDTHS[widthIdx], x1: e.clientX, y1: e.clientY, x2: e.clientX, y2: e.clientY, points: [{ x: e.clientX, y: e.clientY }] };
    }
  });

  ui.addEventListener('mousemove', (e) => {
    if (!sel && frozenImg && initData?.mode === 'screenshot') {
      loupe.style.display = 'block';
      loupe.style.left = Math.min(W - 124, e.clientX + 16) + 'px';
      loupe.style.top = Math.min(H - 124, e.clientY + 16) + 'px';
      const sx = (e.clientX / W) * frozenImg.naturalWidth - 14;
      const sy = (e.clientY / H) * frozenImg.naturalHeight - 14;
      loupeCtx.imageSmoothingEnabled = false;
      loupeCtx.clearRect(0, 0, 112, 112);
      loupeCtx.drawImage(frozenImg, sx, sy, 28, 28, 0, 0, 112, 112);
      loupeCtx.strokeStyle = '#38bdf8'; loupeCtx.lineWidth = 1;
      loupeCtx.beginPath(); loupeCtx.moveTo(56, 0); loupeCtx.lineTo(56, 112); loupeCtx.moveTo(0, 56); loupeCtx.lineTo(112, 56); loupeCtx.stroke();
    } else {
      loupe.style.display = 'none';
    }
    if (dragMode === 'select' && dragStart) {
      sel = { x: Math.min(dragStart.x, e.clientX), y: Math.min(dragStart.y, e.clientY), w: Math.abs(e.clientX - dragStart.x), h: Math.abs(e.clientY - dragStart.y) };
      redraw();
    } else if (dragMode === 'draw' && draftShape) {
      draftShape.x2 = e.clientX; draftShape.y2 = e.clientY;
      if (tool === 'freehand' || tool === 'highlighter') draftShape.points.push({ x: e.clientX, y: e.clientY });
      redraw();
    }
  });

  ui.addEventListener('mouseup', () => {
    if (dragMode === 'select') {
      dragMode = null;
      if (!sel || sel.w < 4 || sel.h < 4) { sel = null; redraw(); return; }
      loupe.style.display = 'none';
      if (initData?.mode === 'record') placeBar(recSetupBar, sel);
      else placeBar(toolbar, sel);
      redraw();
    } else if (dragMode === 'draw' && draftShape) {
      dragMode = null;
      undoStack.push(shapes.slice());
      shapes.push(draftShape); draftShape = null; redoStack = [];
      redraw();
    }
  });

  textEditor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const txt = textEditor.value.trim();
      if (txt) {
        undoStack.push(shapes.slice());
        shapes.push({ tool: 'text', color, width: WIDTHS[widthIdx], x1: Number(textEditor.dataset.x), y1: Number(textEditor.dataset.y), text: txt });
        redoStack = []; redraw();
      }
      textEditor.style.display = 'none';
    } else if (e.key === 'Escape') {
      textEditor.style.display = 'none';
    }
  });

  toolbar.querySelectorAll('[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      tool = btn.dataset.tool;
      toolbar.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('active', b === btn));
    });
  });
  document.getElementById('width-btn').onclick = () => { widthIdx = (widthIdx + 1) % WIDTHS.length; };
  document.getElementById('undo-btn').onclick = () => { if (undoStack.length) { redoStack.push(shapes.slice()); shapes = undoStack.pop(); redraw(); } };
  document.getElementById('redo-btn').onclick = () => { if (redoStack.length) { undoStack.push(shapes.slice()); shapes = redoStack.pop(); redraw(); } };
  document.getElementById('clear-btn').onclick = () => { if (shapes.length) { undoStack.push(shapes.slice()); shapes = []; redoStack = []; redraw(); } };
  document.getElementById('cancel-btn').onclick = () => api.close();
  document.getElementById('copy-btn').onclick = async () => { const b64 = exportCroppedPngBase64(); if (b64) { await api.copyPng(b64); api.close(); } };
  document.getElementById('save-btn').onclick = async () => { const b64 = exportCroppedPngBase64(); if (b64) { await api.savePng(b64, 'screenshot-' + Date.now() + '.png'); api.close(); } };
  document.getElementById('send-active-btn').onclick = () => void doDeliver(getActiveSession(), 'image');
  document.getElementById('send-pick-btn').onclick = () => openSessionPicker('image');

  document.getElementById('ocr-btn').onclick = async () => {
    const b64 = exportCroppedPngBase64();
    if (!b64) return;
    ocrPanel.style.display = 'flex';
    ocrPanel.style.left = Math.max(12, W / 2 - 170) + 'px';
    ocrPanel.style.top = Math.max(12, H / 2 - 160) + 'px';
    document.getElementById('ocr-text').value = 'Recognizing...';
    document.getElementById('tr-wrap').style.display = 'none';
    const res = await api.ocr(b64);
    document.getElementById('ocr-text').value = res?.ok ? (res.text || '') : ('Error: ' + (res?.error || 'ocr_failed'));
    const trBtn = document.getElementById('ocr-translate-btn');
    trBtn.style.display = initData?.capabilities?.translateAvailable ? 'inline-block' : 'none';
  };
  document.getElementById('ocr-close-btn').onclick = () => { ocrPanel.style.display = 'none'; };
  document.getElementById('ocr-copy-btn').onclick = () => void api.copyText(document.getElementById('ocr-text').value);
  document.getElementById('ocr-translate-btn').onclick = async () => {
    const text = document.getElementById('ocr-text').value;
    if (!text.trim()) return;
    document.getElementById('tr-wrap').style.display = 'flex';
    document.getElementById('tr-text').value = 'Translating...';
    const res = await api.translate(text, initData?.translateTargetLang);
    document.getElementById('tr-text').value = res?.ok ? (res.translatedText || '') : ('Error: ' + (res?.error || 'translate_failed'));
  };
  document.getElementById('ocr-send-btn').onclick = () => {
    const active = getActiveSession();
    if (active) void doDeliver(active, 'text');
    else openSessionPicker('text');
  };

  document.getElementById('session-close-btn').onclick = () => { sessionPanel.style.display = 'none'; };
  document.getElementById('session-search').oninput = () => renderSessionList();

  function formatDuration(sec) {
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  async function startAreaRecording() {
    if (!sel || !initData) return;
    recSetupBar.style.display = 'none';
    const wantsMic = document.getElementById('rec-mic').checked;
    try {
      const videoStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: initData.sourceId,
            maxFrameRate: 30,
          },
        },
      });
      const vid = document.createElement('video');
      vid.srcObject = videoStream; vid.muted = true; await vid.play();
      const cw = Math.max(2, Math.round(sel.w * DPR) & ~1);
      const ch = Math.max(2, Math.round(sel.h * DPR) & ~1);
      const cropCanvas = document.createElement('canvas'); cropCanvas.width = cw; cropCanvas.height = ch;
      const cropCtx = cropCanvas.getContext('2d');
      const sx = (sel.x / W) * vid.videoWidth, sy = (sel.y / H) * vid.videoHeight;
      const sw = (sel.w / W) * vid.videoWidth, sh = (sel.h / H) * vid.videoHeight;
      const drawFrame = () => {
        if (!recRecorder || recRecorder.state === 'inactive') return;
        cropCtx.drawImage(vid, sx, sy, sw, sh, 0, 0, cw, ch);
        recRaf = requestAnimationFrame(drawFrame);
      };
      const outStream = cropCanvas.captureStream(30);
      if (wantsMic) {
        try {
          const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          for (const t of mic.getAudioTracks()) outStream.addTrack(t);
          recMedia = [videoStream, mic];
        } catch { recMedia = [videoStream]; }
      } else { recMedia = [videoStream]; }

      const mime = MediaRecorder.isTypeSupported('video/mp4;codecs=avc1')
        ? 'video/mp4;codecs=avc1'
        : (MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm');
      const ext = mime.includes('mp4') ? 'mp4' : 'webm';
      pendingVideoMime = mime.split(';')[0];
      const opened = await api.recordingOpen(ext);
      if (!opened?.ok) { for (const s of recMedia) s.getTracks().forEach(t => t.stop()); api.close(); return; }
      recStreamId = opened.streamId; recBytes = 0; recStartMs = Date.now(); recPaused = false;
      recRecorder = new MediaRecorder(outStream, { mimeType: mime });
      recRecorder.ondataavailable = async (ev) => {
        if (ev.data && ev.data.size > 0 && recStreamId) {
          const buf = new Uint8Array(await ev.data.arrayBuffer());
          const r = await api.recordingChunk(recStreamId, buf);
          if (r?.bytesWritten) recBytes = r.bytesWritten;
        }
      };
      recRecorder.onstop = async () => {
        if (recRaf) cancelAnimationFrame(recRaf);
        if (recTimerHandle) clearInterval(recTimerHandle);
        if (recMedia) { for (const s of recMedia) s.getTracks().forEach(t => t.stop()); recMedia = null; }
        await api.setRecordingState(false);
        const sid = recStreamId; recStreamId = null;
        if (!sid) return;
        const fin = await api.recordingFinish(sid);
        if (!fin?.ok || !fin.filePath) { api.close(); return; }
        pendingVideoPath = fin.filePath;
        api.setClickThrough(false);
        recDurationSec = Math.max(1, Math.round((Date.now() - recStartMs) / 1000));
        recBorder.style.display = 'none'; recBar.style.display = 'none';
        bg.style.display = 'block'; annot.style.display = 'block'; ui.style.display = 'block';
        const vEl = document.getElementById('rec-video');
        vEl.src = 'file://' + encodeURI(pendingVideoPath);
        document.getElementById('rec-meta').textContent = formatDuration(recDurationSec) + ' · ' + ((fin.bytesWritten || recBytes) / (1024 * 1024)).toFixed(1) + ' MB';
        recPreview.style.display = 'flex';
        recPreview.style.left = Math.max(12, W / 2 - 210) + 'px';
        recPreview.style.top = Math.max(12, H / 2 - 200) + 'px';
      };

      bg.style.display = 'none'; annot.style.display = 'none'; ui.style.display = 'none'; sizeBadge.style.display = 'none';
      recBorder.style.display = 'block'; recBorder.style.left = sel.x + 'px'; recBorder.style.top = sel.y + 'px'; recBorder.style.width = sel.w + 'px'; recBorder.style.height = sel.h + 'px';
      recBar.style.display = 'flex';
      await api.setRecordingState(true);
      api.setClickThrough(true);
      recRecorder.start(1000);
      drawFrame();
      recTimerHandle = setInterval(() => {
        if (!recPaused) document.getElementById('rec-timer').textContent = formatDuration((Date.now() - recStartMs) / 1000);
      }, 500);
    } catch { api.close(); }
  }

  recBar.addEventListener('mouseenter', () => { if (recRecorder) api.setClickThrough(false); });
  recBar.addEventListener('mouseleave', () => { if (recRecorder) api.setClickThrough(true); });
  document.getElementById('rec-start-btn').onclick = () => void startAreaRecording();
  document.getElementById('rec-cancel-btn').onclick = () => api.close();
  document.getElementById('rec-pause-btn').onclick = () => {
    if (!recRecorder) return;
    if (recRecorder.state === 'recording') { recRecorder.pause(); recPaused = true; document.getElementById('rec-pause-btn').textContent = 'Resume'; }
    else if (recRecorder.state === 'paused') { recRecorder.resume(); recPaused = false; document.getElementById('rec-pause-btn').textContent = 'Pause'; }
  };
  document.getElementById('rec-stop-btn').onclick = () => { if (recRecorder && recRecorder.state !== 'inactive') recRecorder.stop(); };
  document.getElementById('rec-abort-btn').onclick = async () => {
    const sid = recStreamId; recStreamId = null;
    if (recRecorder && recRecorder.state !== 'inactive') recRecorder.stop();
    if (sid) await api.recordingAbort(sid);
    await api.setRecordingState(false);
    api.close();
  };
  document.getElementById('rec-preview-close').onclick = () => api.close();
  document.getElementById('rec-copy-btn').onclick = () => { if (pendingVideoPath) void api.copyText(pendingVideoPath); };
  document.getElementById('rec-save-btn').onclick = async () => {
    if (!pendingVideoPath) return;
    const ext = pendingVideoMime.includes('mp4') ? 'mp4' : 'webm';
    await api.saveVideo(pendingVideoPath, 'recording-' + Date.now() + '.' + ext);
    api.close();
  };
  document.getElementById('rec-send-active-btn').onclick = () => void doDeliver(getActiveSession(), 'video');
  document.getElementById('rec-send-pick-btn').onclick = () => openSessionPicker('video');

  window.addEventListener('keydown', (e) => {
    if (document.activeElement === textEditor) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Escape') { api.close(); return; }
    if (e.key.toLowerCase() === 'f' && !mod && !recRecorder) {
      sel = { x: 0, y: 0, w: W, h: H };
      if (initData?.mode === 'record') placeBar(recSetupBar, sel);
      else placeBar(toolbar, sel);
      redraw();
      return;
    }
    if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); document.getElementById('undo-btn').click(); }
    else if (mod && e.key.toLowerCase() === 'z' && e.shiftKey) { e.preventDefault(); document.getElementById('redo-btn').click(); }
    else if (mod && e.key.toLowerCase() === 'c' && sel && initData?.mode === 'screenshot') { e.preventDefault(); document.getElementById('copy-btn').click(); }
    else if (mod && e.key.toLowerCase() === 's' && sel && initData?.mode === 'screenshot') { e.preventDefault(); document.getElementById('save-btn').click(); }
    else if (e.key === 'Enter' && sel && initData?.mode === 'screenshot' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
      e.preventDefault(); document.getElementById('copy-btn').click();
    }
  });

  api.onStopCommand(() => { if (recRecorder && recRecorder.state !== 'inactive') recRecorder.stop(); });
  api.onInit((data) => {
    initData = data;
    resizeCanvases();
    renderSwatches();
    const active = getActiveSession();
    const label = active ? (active.label || active.sessionName) : 'AI';
    document.getElementById('send-active-btn').textContent = '→ ' + label;
    document.getElementById('rec-send-active-btn').textContent = '→ ' + label;
    frozenImg = new Image();
    frozenImg.onload = () => { drawBg(); redraw(); };
    frozenImg.src = data.frozenFrameDataUrl;
  });
})();
</script>
</body>
</html>`;
}

export function createElectronCaptureOverlayController(
  host: CaptureOverlayHostApi,
  deps: ElectronOverlayDeps,
): CaptureOverlayControllerLike {
  const preloadPath = deps.preloadPath ?? path.join(THIS_DIR, 'capture-overlay-preload.cjs');
  let win: ElectronBrowserWindow | null = null;
  let recordingActive = false;
  let ipcWired = false;
  let activeStreamId: string | null = null;

  const isOverlaySender = (sender: unknown): boolean => Boolean(win && !win.isDestroyed() && win.webContents === sender);

  const wireIpc = (): void => {
    if (ipcWired) return;
    ipcWired = true;
    const { ipcMain } = deps;
    ipcMain.handle(OVERLAY_CHANNELS.close, (ev) => {
      if (!isOverlaySender(ev.sender)) return;
      close();
    });
    ipcMain.handle(OVERLAY_CHANNELS.copyPng, (ev, pngBase64: string) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      return host.copyPng(String(pngBase64 ?? ''));
    });
    ipcMain.handle(OVERLAY_CHANNELS.copyText, (ev, text: string) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      return host.copyText(String(text ?? ''));
    });
    ipcMain.handle(OVERLAY_CHANNELS.savePng, async (ev, payload: { pngBase64?: string; defaultName?: string }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
      const buf = Buffer.from(String(payload?.pngBase64 ?? ''), 'base64');
      const res = await deps.dialog.showSaveDialog({
        defaultPath: payload?.defaultName || `screenshot-${Date.now()}.png`,
        filters: [{ name: 'PNG Image', extensions: ['png'] }],
      });
      if (res.canceled || !res.filePath) return { ok: false, error: 'cancelled' };
      writeFileSync(res.filePath, buf);
      return { ok: true, savedPath: res.filePath };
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
    ipcMain.handle(OVERLAY_CHANNELS.getCapabilities, async (ev) => {
      if (!isOverlaySender(ev.sender)) return null;
      return host.getCapabilities();
    });
    ipcMain.handle(OVERLAY_CHANNELS.deliver, async (ev, req: Omit<PcCaptureDeliveryRequest, 'requestId'>) => {
      if (!isOverlaySender(ev.sender)) return { requestId: '', ok: false, error: 'untrusted' };
      return host.deliverCapture(req);
    });
    ipcMain.handle(OVERLAY_CHANNELS.recordingOpen, (ev, payload: { ext?: 'mp4' | 'webm' }) => {
      if (!isOverlaySender(ev.sender)) return { ok: false, error: 'untrusted' };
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
      return host.finishRecordingStream(id);
    });
    ipcMain.handle(OVERLAY_CHANNELS.recordingAbort, (ev, payload: { streamId?: string }) => {
      if (!isOverlaySender(ev.sender)) return;
      const id = String(payload?.streamId ?? '');
      if (activeStreamId === id) activeStreamId = null;
      host.abortRecordingStream(id);
    });
    ipcMain.handle(OVERLAY_CHANNELS.recordingState, (ev, payload: { active?: boolean }) => {
      if (!isOverlaySender(ev.sender)) return;
      recordingActive = Boolean(payload?.active);
      host.onOverlayStateChanged();
    });
    ipcMain.handle(OVERLAY_CHANNELS.setClickThrough, (ev, payload: { ignore?: boolean }) => {
      if (!isOverlaySender(ev.sender) || !win || win.isDestroyed()) return;
      win.setIgnoreMouseEvents(Boolean(payload?.ignore), { forward: true });
    });
  };

  const open = async (mode: 'screenshot' | 'record'): Promise<void> => {
    close();
    wireIpc();
    const display = deps.screen.getDisplayNearestPoint(deps.screen.getCursorScreenPoint());
    const { bounds, scaleFactor } = display;
    const sources = await deps.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.max(1, Math.round(bounds.width * scaleFactor)),
        height: Math.max(1, Math.round(bounds.height * scaleFactor)),
      },
    });
    const source = sources.find((s) => String(s.display_id) === String(display.id)) ?? sources[0];
    if (!source) {
      throw new Error('screen_source_unavailable');
    }
    const frozenFrameDataUrl = source.thumbnail.toDataURL();
    const capabilities = await host.getCapabilities();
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
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    win = overlayWin;
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
    overlayWin.on('closed', () => {
      if (win === overlayWin) {
        win = null;
        recordingActive = false;
        if (activeStreamId) {
          host.abortRecordingStream(activeStreamId);
          activeStreamId = null;
        }
        host.onOverlayStateChanged();
      }
    });
    overlayWin.webContents.once('did-finish-load', () => {
      if (win === overlayWin && !overlayWin.isDestroyed()) {
        overlayWin.webContents.send(OVERLAY_CHANNELS.init, initPayload);
        overlayWin.show();
        overlayWin.focus();
      }
    });
    await overlayWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildOverlayHtml())}`);
    host.onOverlayStateChanged();
  };

  const close = (): void => {
    const active = win;
    win = null;
    recordingActive = false;
    if (activeStreamId) {
      host.abortRecordingStream(activeStreamId);
      activeStreamId = null;
    }
    if (active && !active.isDestroyed()) {
      active.destroy();
    }
    host.onOverlayStateChanged();
  };

  return {
    openScreenshotOverlay: () => open('screenshot'),
    openRecordingOverlay: () => open('record'),
    stopActiveRecording: () => {
      if (!recordingActive || !win || win.isDestroyed()) return false;
      win.webContents.send(OVERLAY_CHANNELS.stopCommand);
      return true;
    },
    isRecordingActive: () => recordingActive,
    isOverlayOpen: () => Boolean(win && !win.isDestroyed()),
    close,
  };
}
