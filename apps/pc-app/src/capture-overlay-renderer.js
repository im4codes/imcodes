(() => {
  'use strict';

  const api = window.__IMCODES_CAPTURE_OVERLAY__;
  const COLORS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#3b82f6', '#a855f7', '#ffffff', '#111827'];
  const WIDTHS = [2, 4, 7];
  const bg = document.getElementById('bg');
  const bgCtx = bg.getContext('2d');
  const annot = document.getElementById('annot');
  const annotCtx = annot.getContext('2d');
  const ui = document.getElementById('ui');
  const uiCtx = ui.getContext('2d');
  const loupe = document.getElementById('loupe');
  const loupeCtx = loupe.getContext('2d');
  const sizeBadge = document.getElementById('size-badge');
  const statusBanner = document.getElementById('status-banner');
  const toolbar = document.getElementById('toolbar');
  const recSetupBar = document.getElementById('rec-setup-bar');
  const recBar = document.getElementById('rec-bar');
  const recBorder = document.getElementById('rec-border');
  const ocrPanel = document.getElementById('ocr-panel');
  const sessionPanel = document.getElementById('session-panel');
  const recPreview = document.getElementById('rec-preview');
  const textEditor = document.getElementById('text-editor');

  let initData = null;
  let frozenImg = null;
  let W = window.innerWidth;
  let H = window.innerHeight;
  let DPR = window.devicePixelRatio || 1;
  let sel = null;
  let dragMode = null;
  let dragHandle = null;
  let dragStart = null;
  let dragOrigSel = null;
  let tool = 'rect';
  let color = COLORS[0];
  let widthIdx = 1;
  let shapes = [];
  let undoStack = [];
  let redoStack = [];
  let draftShape = null;
  let pendingDeliverKind = 'image';
  let pendingVideoPath = null;
  let pendingVideoMime = 'video/mp4';
  let recStreamId = null;
  let recRecorder = null;
  let recMedia = null;
  let recVideoEl = null;
  let recTimerHandle = null;
  let recStartMs = 0;
  let recPaused = false;
  let recWantsMic = false;
  let recRaf = null;
  let recBytes = 0;
  let recDurationSec = 0;
  let recChunkChain = Promise.resolve();
  let recChunkError = null;
  let recAborted = false;
  let recInsideCrop = false;
  let statusTimer = null;

  function showStatus(msg, isError) {
    if (!statusBanner) return;
    statusBanner.textContent = String(msg || '');
    statusBanner.style.background = isError ? 'rgba(185,28,28,0.95)' : 'rgba(15,23,42,0.92)';
    statusBanner.style.display = 'block';
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusBanner.style.display = 'none';
    }, isError ? 5000 : 2500);
  }

  function resizeCanvases() {
    W = window.innerWidth;
    H = window.innerHeight;
    DPR = window.devicePixelRatio || 1;
    for (const c of [bg, annot, ui]) {
      c.width = Math.round(W * DPR);
      c.height = Math.round(H * DPR);
      c.style.width = W + 'px';
      c.style.height = H + 'px';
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
      b.onclick = () => {
        color = c;
        renderSwatches();
      };
      host.appendChild(b);
    }
  }

  function getActiveSession() {
    const list = (initData && initData.sessions) || [];
    // Never guess list[0] when no session is explicitly marked active.
    return list.find((s) => s && s.isActive === true) || null;
  }

  function updateActiveButtons() {
    const active = getActiveSession();
    const label = active ? (active.label || active.sessionName) : 'Choose AI';
    document.getElementById('send-active-btn').textContent = active ? ('→ ' + label) : label;
    document.getElementById('rec-send-active-btn').textContent = active ? ('→ ' + label) : label;
    document.getElementById('ocr-send-btn').textContent = active ? ('→ ' + label) : 'Send text to AI';
  }

  function computeDpiCropRect(selectionLogical, dispW, dispH, imgW, imgH) {
    const safeDispW = Math.max(1, dispW);
    const safeDispH = Math.max(1, dispH);
    const safeImgW = Math.max(1, Math.round(imgW));
    const safeImgH = Math.max(1, Math.round(imgH));
    const scaleX = safeImgW / safeDispW;
    const scaleY = safeImgH / safeDispH;
    const rawX = Math.floor(selectionLogical.x * scaleX);
    const rawY = Math.floor(selectionLogical.y * scaleY);
    const rawW = Math.ceil(selectionLogical.w * scaleX);
    const rawH = Math.ceil(selectionLogical.h * scaleY);
    const x = Math.min(Math.max(0, rawX), safeImgW - 1);
    const y = Math.min(Math.max(0, rawY), safeImgH - 1);
    const w = Math.min(Math.max(1, rawW), safeImgW - x);
    const h = Math.min(Math.max(1, rawH), safeImgH - y);
    return { x, y, w, h };
  }

  function getSelectionHandles(rect) {
    const mx = rect.x + rect.w / 2;
    const my = rect.y + rect.h / 2;
    return [
      { handle: 'nw', x: rect.x, y: rect.y },
      { handle: 'n', x: mx, y: rect.y },
      { handle: 'ne', x: rect.x + rect.w, y: rect.y },
      { handle: 'e', x: rect.x + rect.w, y: my },
      { handle: 'se', x: rect.x + rect.w, y: rect.y + rect.h },
      { handle: 's', x: mx, y: rect.y + rect.h },
      { handle: 'sw', x: rect.x, y: rect.y + rect.h },
      { handle: 'w', x: rect.x, y: my },
    ];
  }

  function hitTestSelectionHandle(rect, px, py, tolerance, allowMove) {
    for (const h of getSelectionHandles(rect)) {
      if (Math.abs(px - h.x) <= tolerance && Math.abs(py - h.y) <= tolerance) {
        return h.handle;
      }
    }
    if (allowMove && px >= rect.x && px <= rect.x + rect.w && py >= rect.y && py <= rect.y + rect.h) {
      return 'move';
    }
    return null;
  }

  function applySelectionHandleDrag(orig, handle, dx, dy) {
    const minSize = 8;
    if (handle === 'move') {
      const nx = Math.min(Math.max(0, orig.x + dx), Math.max(0, W - orig.w));
      const ny = Math.min(Math.max(0, orig.y + dy), Math.max(0, H - orig.h));
      return { x: nx, y: ny, w: orig.w, h: orig.h };
    }
    let left = orig.x;
    let top = orig.y;
    let right = orig.x + orig.w;
    let bottom = orig.y + orig.h;
    if (handle.includes('w')) left = Math.min(right - minSize, Math.max(0, left + dx));
    if (handle.includes('e')) right = Math.max(left + minSize, Math.min(W, right + dx));
    if (handle.includes('n')) top = Math.min(bottom - minSize, Math.max(0, top + dy));
    if (handle.includes('s')) bottom = Math.max(top + minSize, Math.min(H, bottom + dy));
    return {
      x: Math.min(Math.max(0, left), Math.max(0, W - minSize)),
      y: Math.min(Math.max(0, top), Math.max(0, H - minSize)),
      w: Math.max(minSize, right - left),
      h: Math.max(minSize, bottom - top),
    };
  }

  function placeFloatingBarOutsideRect(rect, barW, barH) {
    const gap = 10;
    const maxLeft = Math.max(8, W - barW - 8);
    const centeredLeft = Math.min(Math.max(8, rect.x + (rect.w - barW) / 2), maxLeft);
    if (rect.y + rect.h + gap + barH <= H - 8) {
      return { left: centeredLeft, top: rect.y + rect.h + gap, insideCrop: false };
    }
    if (rect.y - gap - barH >= 8) {
      return { left: centeredLeft, top: rect.y - gap - barH, insideCrop: false };
    }
    if (rect.x + rect.w + gap + barW <= W - 8) {
      return {
        left: rect.x + rect.w + gap,
        top: Math.min(Math.max(8, rect.y + 8), Math.max(8, H - barH - 8)),
        insideCrop: false,
      };
    }
    if (rect.x - gap - barW >= 8) {
      return {
        left: rect.x - gap - barW,
        top: Math.min(Math.max(8, rect.y + 8), Math.max(8, H - barH - 8)),
        insideCrop: false,
      };
    }
    return { left: Math.max(8, Math.round((W - barW) / 2)), top: 14, insideCrop: true };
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
      const rx = Math.abs(s.x2 - s.x1) / 2;
      const ry = Math.abs(s.y2 - s.y1) / 2;
      ctx.beginPath();
      ctx.ellipse((s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (s.tool === 'arrow') {
      const dx = s.x2 - s.x1;
      const dy = s.y2 - s.y1;
      const ang = Math.atan2(dy, dx);
      const len = Math.max(10, s.width * 3.2);
      ctx.beginPath();
      ctx.moveTo(s.x1, s.y1);
      ctx.lineTo(s.x2, s.y2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(s.x2, s.y2);
      ctx.lineTo(s.x2 - len * Math.cos(ang - Math.PI / 6), s.y2 - len * Math.sin(ang - Math.PI / 6));
      ctx.lineTo(s.x2 - len * Math.cos(ang + Math.PI / 6), s.y2 - len * Math.sin(ang + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    } else if (s.tool === 'freehand' || s.tool === 'highlighter') {
      if (s.tool === 'highlighter') {
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = s.width * 4;
      }
      const pts = s.points || [];
      if (pts.length > 0) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
      }
    } else if (s.tool === 'text' && s.text) {
      ctx.font = '600 ' + (14 + s.width * 2) + 'px -apple-system, sans-serif';
      ctx.fillText(s.text, s.x1, s.y1);
    } else if (s.tool === 'step') {
      ctx.beginPath();
      ctx.arc(s.x1, s.y1, 13, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = s.color === '#ffffff' ? '#111827' : '#ffffff';
      ctx.font = '700 13px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(s.stepNumber || 1), s.x1, s.y1 + 0.5);
    } else if (s.tool === 'mosaic' && mosaicSource) {
      const rx = Math.min(s.x1, s.x2);
      const ry = Math.min(s.y1, s.y2);
      const rw = Math.max(1, Math.abs(s.x2 - s.x1));
      const rh = Math.max(1, Math.abs(s.y2 - s.y1));
      const blk = Math.max(8, s.width * 3);
      const crop = computeDpiCropRect({ x: rx, y: ry, w: rw, h: rh }, W, H, mosaicSource.width, mosaicSource.height);
      const tw = Math.max(1, Math.round(rw / blk));
      const th = Math.max(1, Math.round(rh / blk));
      const tmp = document.createElement('canvas');
      tmp.width = tw;
      tmp.height = th;
      const tctx = tmp.getContext('2d');
      tctx.imageSmoothingEnabled = false;
      tctx.drawImage(mosaicSource, crop.x, crop.y, crop.w, crop.h, 0, 0, tw, th);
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
      uiCtx.strokeStyle = '#38bdf8';
      uiCtx.lineWidth = 1.5;
      uiCtx.strokeRect(sel.x, sel.y, sel.w, sel.h);
      if (!recRecorder) {
        for (const h of getSelectionHandles(sel)) {
          uiCtx.fillStyle = '#ffffff';
          uiCtx.strokeStyle = '#0284c7';
          uiCtx.lineWidth = 1.5;
          uiCtx.fillRect(h.x - 4, h.y - 4, 8, 8);
          uiCtx.strokeRect(h.x - 4, h.y - 4, 8, 8);
        }
      }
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
    const bw = el.offsetWidth || 420;
    const bh = el.offsetHeight || 40;
    const left = Math.min(Math.max(8, r.x + r.w - bw), Math.max(8, W - bw - 8));
    let top = r.y + r.h + 8;
    if (top + bh > H - 8) top = r.y - bh - 8 >= 8 ? r.y - bh - 8 : Math.max(8, H - bh - 8);
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }

  function exportCroppedPngBase64() {
    if (!sel || !frozenImg) return '';
    const imgCrop = computeDpiCropRect(sel, W, H, frozenImg.naturalWidth, frozenImg.naturalHeight);
    const annotCrop = computeDpiCropRect(sel, W, H, annot.width, annot.height);
    const out = document.createElement('canvas');
    out.width = imgCrop.w;
    out.height = imgCrop.h;
    const ctx = out.getContext('2d');
    ctx.drawImage(frozenImg, imgCrop.x, imgCrop.y, imgCrop.w, imgCrop.h, 0, 0, imgCrop.w, imgCrop.h);
    ctx.drawImage(annot, annotCrop.x, annotCrop.y, annotCrop.w, annotCrop.h, 0, 0, imgCrop.w, imgCrop.h);
    return out.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  }

  function getDeliverMode() {
    const el = document.querySelector('input[name="dmode"]:checked');
    return el && el.value === 'send_now' ? 'send_now' : 'attach';
  }

  async function doDeliver(target, kind) {
    if (!target) {
      openSessionPicker(kind);
      return;
    }
    const caption = document.getElementById('caption-input').value || undefined;
    const mode = getDeliverMode();
    let res = null;
    if (kind === 'image') {
      const b64 = exportCroppedPngBase64();
      if (!b64) return;
      res = await api.deliver({
        kind: 'image',
        mode,
        target,
        fileName: 'screenshot-' + Date.now() + '.png',
        mimeType: 'image/png',
        bytesBase64: b64,
        caption,
        focusMainWindow: true,
      });
    } else if (kind === 'text') {
      const text = document.getElementById('ocr-text').value;
      if (!text.trim()) return;
      res = await api.deliver({
        kind: 'text',
        mode,
        target,
        fileName: 'ocr-' + Date.now() + '.txt',
        mimeType: 'text/plain',
        text,
        caption,
        focusMainWindow: true,
      });
    } else if (kind === 'video' && pendingVideoPath) {
      const ext = pendingVideoMime.includes('mp4') ? 'mp4' : 'webm';
      res = await api.deliver({
        kind: 'video',
        mode,
        target,
        fileName: 'recording-' + Date.now() + '.' + ext,
        mimeType: pendingVideoMime,
        filePath: pendingVideoPath,
        caption,
        focusMainWindow: true,
      });
    }
    if (!res || !res.ok) {
      showStatus('Send failed: ' + ((res && res.error) || 'unknown_error'), true);
      return;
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

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderSessionList() {
    const q = (document.getElementById('session-search').value || '').trim().toLowerCase();
    const list = ((initData && initData.sessions) || []).slice().sort((a, b) => Number(Boolean(b.isActive)) - Number(Boolean(a.isActive)));
    const host = document.getElementById('session-list');
    host.innerHTML = '';
    for (const s of list) {
      const hay = ((s.serverName || '') + ' ' + (s.label || '') + ' ' + (s.sessionName || '')).toLowerCase();
      if (q && !hay.includes(q)) continue;
      const item = document.createElement('div');
      item.className = 'session-item';
      item.innerHTML =
        '<span><span class="dot" style="background:' + (s.state === 'idle' || s.state === 'running' ? '#22c55e' : '#94a3b8') + '"></span>' +
        escapeHtml(s.label || s.sessionName) + (s.isSub ? ' [sub]' : '') + (s.isActive ? ' ★' : '') + '</span>' +
        '<span style="color:#94a3b8;font-size:11px;">' + escapeHtml(s.serverName || '') + '</span>';
      item.onclick = () => void doDeliver(s, pendingDeliverKind);
      host.appendChild(item);
    }
    if (!host.children.length) {
      host.innerHTML = '<div style="color:#94a3b8;padding:6px;">No sessions available</div>';
    }
  }

  ui.addEventListener('mousedown', (e) => {
    if (e.button === 2) {
      api.close();
      return;
    }
    if (!initData || recRecorder) return;
    if (!sel) {
      dragMode = 'select';
      dragStart = { x: e.clientX, y: e.clientY };
      sel = { x: e.clientX, y: e.clientY, w: 0, h: 0 };
      return;
    }
    const hit = hitTestSelectionHandle(sel, e.clientX, e.clientY, 8, initData.mode === 'record');
    if (hit) {
      dragMode = 'resize';
      dragHandle = hit;
      dragStart = { x: e.clientX, y: e.clientY };
      dragOrigSel = { x: sel.x, y: sel.y, w: sel.w, h: sel.h };
      return;
    }
    if (initData.mode === 'screenshot') {
      if (tool === 'text') {
        textEditor.style.display = 'block';
        textEditor.style.left = e.clientX + 'px';
        textEditor.style.top = e.clientY + 'px';
        textEditor.value = '';
        textEditor.dataset.x = String(e.clientX);
        textEditor.dataset.y = String(e.clientY);
        textEditor.focus();
        return;
      }
      if (tool === 'step') {
        const nextNum = shapes.filter((s) => s.tool === 'step').reduce((m, s) => Math.max(m, s.stepNumber || 0), 0) + 1;
        undoStack.push(shapes.slice());
        shapes.push({ tool: 'step', color, width: WIDTHS[widthIdx], x1: e.clientX, y1: e.clientY, stepNumber: nextNum });
        redoStack = [];
        redraw();
        return;
      }
      dragMode = 'draw';
      dragStart = { x: e.clientX, y: e.clientY };
      draftShape = {
        tool,
        color,
        width: WIDTHS[widthIdx],
        x1: e.clientX,
        y1: e.clientY,
        x2: e.clientX,
        y2: e.clientY,
        points: [{ x: e.clientX, y: e.clientY }],
      };
    }
  });

  ui.addEventListener('mousemove', (e) => {
    if (!sel && frozenImg && initData && initData.mode === 'screenshot') {
      loupe.style.display = 'block';
      loupe.style.left = Math.min(W - 124, e.clientX + 16) + 'px';
      loupe.style.top = Math.min(H - 124, e.clientY + 16) + 'px';
      const sx = (e.clientX / Math.max(1, W)) * frozenImg.naturalWidth - 14;
      const sy = (e.clientY / Math.max(1, H)) * frozenImg.naturalHeight - 14;
      loupeCtx.imageSmoothingEnabled = false;
      loupeCtx.clearRect(0, 0, 112, 112);
      loupeCtx.drawImage(frozenImg, sx, sy, 28, 28, 0, 0, 112, 112);
      loupeCtx.strokeStyle = '#38bdf8';
      loupeCtx.lineWidth = 1;
      loupeCtx.beginPath();
      loupeCtx.moveTo(56, 0);
      loupeCtx.lineTo(56, 112);
      loupeCtx.moveTo(0, 56);
      loupeCtx.lineTo(112, 56);
      loupeCtx.stroke();
    } else {
      loupe.style.display = 'none';
    }
    if (dragMode === 'select' && dragStart) {
      sel = {
        x: Math.min(dragStart.x, e.clientX),
        y: Math.min(dragStart.y, e.clientY),
        w: Math.abs(e.clientX - dragStart.x),
        h: Math.abs(e.clientY - dragStart.y),
      };
      redraw();
    } else if (dragMode === 'resize' && dragOrigSel && dragHandle && dragStart) {
      sel = applySelectionHandleDrag(dragOrigSel, dragHandle, e.clientX - dragStart.x, e.clientY - dragStart.y);
      if (initData && initData.mode === 'record') placeBar(recSetupBar, sel);
      else placeBar(toolbar, sel);
      redraw();
    } else if (dragMode === 'draw' && draftShape) {
      draftShape.x2 = e.clientX;
      draftShape.y2 = e.clientY;
      if (tool === 'freehand' || tool === 'highlighter') {
        draftShape.points.push({ x: e.clientX, y: e.clientY });
      }
      redraw();
    }
  });

  ui.addEventListener('mouseup', () => {
    if (dragMode === 'select') {
      dragMode = null;
      if (!sel || sel.w < 4 || sel.h < 4) {
        sel = null;
        redraw();
        return;
      }
      loupe.style.display = 'none';
      if (initData && initData.mode === 'record') placeBar(recSetupBar, sel);
      else placeBar(toolbar, sel);
      redraw();
    } else if (dragMode === 'resize') {
      dragMode = null;
      dragHandle = null;
      dragOrigSel = null;
      redraw();
    } else if (dragMode === 'draw' && draftShape) {
      dragMode = null;
      undoStack.push(shapes.slice());
      shapes.push(draftShape);
      draftShape = null;
      redoStack = [];
      redraw();
    }
  });

  textEditor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const txt = textEditor.value.trim();
      if (txt) {
        undoStack.push(shapes.slice());
        shapes.push({
          tool: 'text',
          color,
          width: WIDTHS[widthIdx],
          x1: Number(textEditor.dataset.x),
          y1: Number(textEditor.dataset.y),
          text: txt,
        });
        redoStack = [];
        redraw();
      }
      textEditor.style.display = 'none';
    } else if (e.key === 'Escape') {
      textEditor.style.display = 'none';
    }
  });

  toolbar.querySelectorAll('[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      tool = btn.dataset.tool;
      toolbar.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  document.getElementById('width-btn').onclick = () => {
    widthIdx = (widthIdx + 1) % WIDTHS.length;
  };
  document.getElementById('undo-btn').onclick = () => {
    if (undoStack.length) {
      redoStack.push(shapes.slice());
      shapes = undoStack.pop();
      redraw();
    }
  };
  document.getElementById('redo-btn').onclick = () => {
    if (redoStack.length) {
      undoStack.push(shapes.slice());
      shapes = redoStack.pop();
      redraw();
    }
  };
  document.getElementById('clear-btn').onclick = () => {
    if (shapes.length) {
      undoStack.push(shapes.slice());
      shapes = [];
      redoStack = [];
      redraw();
    }
  };
  document.getElementById('cancel-btn').onclick = () => api.close();

  document.getElementById('copy-btn').onclick = async () => {
    const b64 = exportCroppedPngBase64();
    if (!b64) return;
    const res = await api.copyPng(b64);
    if (!res || !res.ok) {
      showStatus('Copy failed: ' + ((res && res.error) || 'clipboard_error'), true);
      return;
    }
    api.close();
  };

  document.getElementById('save-btn').onclick = async () => {
    const b64 = exportCroppedPngBase64();
    if (!b64) return;
    const res = await api.savePng(b64, 'screenshot-' + Date.now() + '.png');
    if (!res || !res.ok) {
      if (res && res.error !== 'cancelled') {
        showStatus('Save failed: ' + (res.error || 'write_error'), true);
      }
      return;
    }
    api.close();
  };

  document.getElementById('send-active-btn').onclick = () => {
    const active = getActiveSession();
    if (active) void doDeliver(active, 'image');
    else openSessionPicker('image');
  };
  document.getElementById('send-pick-btn').onclick = () => openSessionPicker('image');

  document.getElementById('ocr-btn').onclick = async () => {
    const b64 = exportCroppedPngBase64();
    if (!b64) return;
    ocrPanel.style.display = 'flex';
    ocrPanel.style.left = Math.max(12, W / 2 - 170) + 'px';
    ocrPanel.style.top = Math.max(12, H / 2 - 160) + 'px';
    const ocrTextEl = document.getElementById('ocr-text');
    const trBtn = document.getElementById('ocr-translate-btn');
    ocrTextEl.value = 'Recognizing...';
    trBtn.style.display = 'none';
    document.getElementById('tr-wrap').style.display = 'none';
    const res = await api.ocr(b64);
    const recognized = res && res.ok ? (res.text || '') : '';
    ocrTextEl.value = res && res.ok ? recognized : ('Error: ' + ((res && res.error) || 'ocr_failed'));
    if (res && res.ok && recognized.trim()) {
      const caps = await api.getCapabilities({
        sourceText: recognized,
        targetLang: initData && initData.translateTargetLang,
      });
      trBtn.style.display = caps && caps.translateAvailable ? 'inline-block' : 'none';
    }
  };
  document.getElementById('ocr-close-btn').onclick = () => {
    ocrPanel.style.display = 'none';
  };
  document.getElementById('ocr-copy-btn').onclick = async () => {
    const res = await api.copyText(document.getElementById('ocr-text').value);
    if (!res || !res.ok) {
      showStatus('Copy failed: ' + ((res && res.error) || 'clipboard_error'), true);
    } else {
      showStatus('Copied text', false);
    }
  };
  document.getElementById('ocr-translate-btn').onclick = async () => {
    const text = document.getElementById('ocr-text').value;
    if (!text.trim()) return;
    document.getElementById('tr-wrap').style.display = 'flex';
    document.getElementById('tr-text').value = 'Translating...';
    const res = await api.translate(text, initData && initData.translateTargetLang);
    document.getElementById('tr-text').value =
      res && res.ok ? (res.translatedText || '') : ('Error: ' + ((res && res.error) || 'translate_failed'));
  };
  document.getElementById('ocr-send-btn').onclick = () => {
    const active = getActiveSession();
    if (active) void doDeliver(active, 'text');
    else openSessionPicker('text');
  };
  document.getElementById('ocr-pick-btn').onclick = () => openSessionPicker('text');

  document.getElementById('session-close-btn').onclick = () => {
    sessionPanel.style.display = 'none';
  };
  document.getElementById('session-search').oninput = () => renderSessionList();

  function formatDuration(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function cleanupMediaHandles() {
    if (recRaf) {
      cancelAnimationFrame(recRaf);
      recRaf = null;
    }
    if (recTimerHandle) {
      clearInterval(recTimerHandle);
      recTimerHandle = null;
    }
    if (recVideoEl) {
      try {
        recVideoEl.srcObject = null;
      } catch {
        // ignore
      }
      recVideoEl = null;
    }
    if (recMedia) {
      for (const s of recMedia) {
        if (s && typeof s.getTracks === 'function') {
          s.getTracks().forEach((t) => t.stop());
        }
      }
      recMedia = null;
    }
  }

  function registerMediaStream(stream) {
    if (!stream) return;
    if (!recMedia) recMedia = [];
    if (!recMedia.includes(stream)) recMedia.push(stream);
  }

  async function togglePauseRecording() {
    if (!recRecorder) return;
    if (recRecorder.state === 'recording') {
      recRecorder.pause();
      recPaused = true;
      document.getElementById('rec-pause-btn').textContent = 'Resume';
    } else if (recRecorder.state === 'paused') {
      recRecorder.resume();
      recPaused = false;
      document.getElementById('rec-pause-btn').textContent = 'Pause';
    } else {
      return;
    }
    await api.setRecordingState(true, {
      paused: recPaused,
      allowMic: recWantsMic,
      allowDisplay: true,
      insideCrop: recInsideCrop,
    });
  }

  async function abortActiveRecording() {
    recAborted = true;
    if (recRecorder && recRecorder.state !== 'inactive') {
      recRecorder.stop();
      return;
    }
    const sid = recStreamId;
    recStreamId = null;
    if (sid) await api.recordingAbort(sid);
    await api.setRecordingState(false, { paused: false, allowMic: false, allowDisplay: false, insideCrop: false });
    api.close();
  }

  async function startAreaRecording() {
    if (!sel || !initData) return;
    recSetupBar.style.display = 'none';
    const wantsMic = Boolean(document.getElementById('rec-mic').checked);
    recAborted = false;
    recChunkError = null;
    recChunkChain = Promise.resolve();
    recWantsMic = wantsMic;
    recMedia = [];
    try {
      // Authorize Electron 45 'display-capture' permission on the isolated overlay session before getUserMedia.
      await api.setRecordingState(false, { paused: false, allowMic: false, allowDisplay: true, insideCrop: false });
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
      // Register screen stream IMMEDIATELY before awaiting vid.play() so any startup failure stops its tracks.
      registerMediaStream(videoStream);
      const vid = document.createElement('video');
      recVideoEl = vid;
      vid.srcObject = videoStream;
      vid.muted = true;
      await vid.play();

      const crop = computeDpiCropRect(sel, W, H, vid.videoWidth, vid.videoHeight);
      const cw = Math.max(2, crop.w & ~1);
      const ch = Math.max(2, crop.h & ~1);
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = cw;
      cropCanvas.height = ch;
      const cropCtx = cropCanvas.getContext('2d');

      const outStream = cropCanvas.captureStream(30);
      registerMediaStream(outStream);
      if (wantsMic) {
        // Authorize microphone permission on the isolated overlay session BEFORE calling getUserMedia.
        await api.setRecordingState(false, { paused: false, allowMic: true, allowDisplay: true, insideCrop: false });
        try {
          const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          registerMediaStream(mic);
          for (const t of mic.getAudioTracks()) outStream.addTrack(t);
        } catch (micErr) {
          recWantsMic = false;
          await api.setRecordingState(false, { paused: false, allowMic: false, allowDisplay: true, insideCrop: false });
          showStatus('Microphone unavailable; recording video only', false);
        }
      }

      const mime = MediaRecorder.isTypeSupported('video/mp4;codecs=avc1')
        ? 'video/mp4;codecs=avc1'
        : (MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm');
      const ext = mime.includes('mp4') ? 'mp4' : 'webm';
      pendingVideoMime = mime.split(';')[0];

      const opened = await api.recordingOpen(ext);
      if (!opened || !opened.ok) {
        cleanupMediaHandles();
        await api.setRecordingState(false, { allowMic: false, allowDisplay: false, insideCrop: false });
        showStatus('Failed to open recording file: ' + ((opened && opened.error) || 'open_failed'), true);
        placeBar(recSetupBar, sel);
        return;
      }

      const sid = opened.streamId;
      recStreamId = sid;
      recBytes = 0;
      recStartMs = Date.now();
      recPaused = false;

      const drawFrame = () => {
        if (!recRecorder || recRecorder.state === 'inactive') return;
        cropCtx.drawImage(vid, crop.x, crop.y, crop.w, crop.h, 0, 0, cw, ch);
        recRaf = requestAnimationFrame(drawFrame);
      };

      const barPlacement = placeFloatingBarOutsideRect(sel, recBar.offsetWidth || 260, recBar.offsetHeight || 40);
      recInsideCrop = barPlacement.insideCrop;
      recBar.style.left = barPlacement.left + 'px';
      recBar.style.top = barPlacement.top + 'px';
      recBar.style.transform = 'none';

      recRecorder = new MediaRecorder(outStream, { mimeType: mime });
      recRecorder.ondataavailable = (ev) => {
        if (!ev.data || ev.data.size <= 0 || recAborted) return;
        const blob = ev.data;
        // Serialize blob conversion AND IPC write on a single chain so stop() waits for tail chunks.
        recChunkChain = recChunkChain.then(async () => {
          if (recAborted || recChunkError) return;
          const buf = new Uint8Array(await blob.arrayBuffer());
          const r = await api.recordingChunk(sid, buf);
          if (!r || !r.ok) {
            recChunkError = (r && r.error) || 'chunk_write_failed';
            showStatus('Recording write failed: ' + recChunkError, true);
            if (recRecorder && recRecorder.state !== 'inactive') {
              recRecorder.stop();
            }
            return;
          }
          if (typeof r.bytesWritten === 'number') recBytes = r.bytesWritten;
        }).catch((err) => {
          recChunkError = (err && err.message) || 'chunk_write_failed';
        });
      };

      recRecorder.onstop = async () => {
        cleanupMediaHandles();
        recRecorder = null;
        // Wait for every queued chunk (including final tail chunk) before finishing the stream.
        await recChunkChain;
        await api.setRecordingState(false, { allowMic: false, allowDisplay: false, insideCrop: false });
        api.setClickThrough(false);
        recStreamId = null;
        if (recAborted) {
          await api.recordingAbort(sid);
          api.close();
          return;
        }
        const fin = await api.recordingFinish(sid);
        if (recChunkError || !fin || !fin.ok || !fin.filePath) {
          bg.style.display = 'block';
          annot.style.display = 'block';
          ui.style.display = 'block';
          recBorder.style.display = 'none';
          recBar.style.display = 'none';
          showStatus('Recording failed: ' + (recChunkError || (fin && fin.error) || 'finish_failed'), true);
          placeBar(recSetupBar, sel);
          return;
        }
        pendingVideoPath = fin.filePath;
        recDurationSec = Math.max(1, Math.round((Date.now() - recStartMs) / 1000));
        recBorder.style.display = 'none';
        recBar.style.display = 'none';
        bg.style.display = 'block';
        annot.style.display = 'block';
        ui.style.display = 'block';
        const vEl = document.getElementById('rec-video');
        vEl.src = fin.previewUrl || '';
        document.getElementById('rec-meta').textContent =
          formatDuration(recDurationSec) + ' · ' + ((fin.bytesWritten || recBytes) / (1024 * 1024)).toFixed(1) + ' MB';
        recPreview.style.display = 'flex';
        recPreview.style.left = Math.max(12, W / 2 - 210) + 'px';
        recPreview.style.top = Math.max(12, H / 2 - 200) + 'px';
      };

      bg.style.display = 'none';
      annot.style.display = 'none';
      ui.style.display = 'none';
      sizeBadge.style.display = 'none';
      if (recInsideCrop) {
        // ScreenCaptureKit on macOS can ignore setContentProtection; when no margin exists outside
        // the crop rect (e.g. fullscreen via F), hide both the floating bar and border completely
        // so zero overlay pixels enter the captured video. Stop via global shortcut or app menu.
        recBorder.style.display = 'none';
        recBar.style.display = 'none';
      } else {
        const hasBorderMargin = sel.x >= 2 && sel.y >= 2 && sel.x + sel.w <= W - 2 && sel.y + sel.h <= H - 2;
        if (hasBorderMargin) {
          recBorder.style.display = 'block';
          recBorder.style.left = (sel.x - 2) + 'px';
          recBorder.style.top = (sel.y - 2) + 'px';
          recBorder.style.width = (sel.w + 4) + 'px';
          recBorder.style.height = (sel.h + 4) + 'px';
        } else {
          recBorder.style.display = 'none';
        }
        recBar.style.display = 'flex';
      }
      await api.setRecordingState(true, { paused: false, allowMic: recWantsMic, allowDisplay: true, insideCrop: recInsideCrop });
      api.setClickThrough(true);
      recRecorder.start(1000);
      drawFrame();
      recTimerHandle = setInterval(() => {
        if (!recPaused) {
          document.getElementById('rec-timer').textContent = formatDuration((Date.now() - recStartMs) / 1000);
        }
      }, 500);
    } catch (err) {
      cleanupMediaHandles();
      recRecorder = null;
      const failedSid = recStreamId;
      recStreamId = null;
      if (failedSid) {
        try {
          await api.recordingAbort(failedSid);
        } catch {
          // ignore abort failure during startup recovery
        }
      }
      await api.setRecordingState(false, { allowMic: false, allowDisplay: false, insideCrop: false });
      api.setClickThrough(false);
      recBorder.style.display = 'none';
      recBar.style.display = 'none';
      bg.style.display = 'block';
      annot.style.display = 'block';
      ui.style.display = 'block';
      showStatus('Recording failed: ' + ((err && err.message) || 'media_error'), true);
      placeBar(recSetupBar, sel);
    }
  }

  recBar.addEventListener('mouseenter', () => {
    if (recRecorder) api.setClickThrough(false);
  });
  recBar.addEventListener('mouseleave', () => {
    if (recRecorder) api.setClickThrough(true);
  });
  document.getElementById('rec-start-btn').onclick = () => void startAreaRecording();
  document.getElementById('rec-cancel-btn').onclick = () => api.close();
  document.getElementById('rec-pause-btn').onclick = () => void togglePauseRecording();
  document.getElementById('rec-stop-btn').onclick = () => {
    if (recRecorder && recRecorder.state !== 'inactive') recRecorder.stop();
  };
  document.getElementById('rec-abort-btn').onclick = () => void abortActiveRecording();
  document.getElementById('rec-preview-close').onclick = () => api.close();
  document.getElementById('rec-copy-btn').onclick = async () => {
    if (!pendingVideoPath) return;
    const res = await api.copyVideo(pendingVideoPath);
    if (!res || !res.ok) {
      showStatus('Copy video failed: ' + ((res && res.error) || 'copy_video_unsupported'), true);
      return;
    }
    showStatus('Copied video file reference', false);
  };
  document.getElementById('rec-save-btn').onclick = async () => {
    if (!pendingVideoPath) return;
    const ext = pendingVideoMime.includes('mp4') ? 'mp4' : 'webm';
    const res = await api.saveVideo(pendingVideoPath, 'recording-' + Date.now() + '.' + ext);
    if (!res || !res.ok) {
      if (res && res.error !== 'cancelled') {
        showStatus('Save failed: ' + (res.error || 'write_error'), true);
      }
      return;
    }
    api.close();
  };
  document.getElementById('rec-send-active-btn').onclick = () => {
    const active = getActiveSession();
    if (active) void doDeliver(active, 'video');
    else openSessionPicker('video');
  };
  document.getElementById('rec-send-pick-btn').onclick = () => openSessionPicker('video');

  window.addEventListener('keydown', (e) => {
    if (document.activeElement === textEditor) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Escape') {
      api.close();
      return;
    }
    if (e.key.toLowerCase() === 'f' && !mod && !recRecorder) {
      sel = { x: 0, y: 0, w: W, h: H };
      if (initData && initData.mode === 'record') placeBar(recSetupBar, sel);
      else placeBar(toolbar, sel);
      redraw();
      return;
    }
    if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
      e.preventDefault();
      document.getElementById('undo-btn').click();
    } else if (mod && e.key.toLowerCase() === 'z' && e.shiftKey) {
      e.preventDefault();
      document.getElementById('redo-btn').click();
    } else if (mod && e.key.toLowerCase() === 'c' && sel && initData && initData.mode === 'screenshot') {
      e.preventDefault();
      document.getElementById('copy-btn').click();
    } else if (mod && e.key.toLowerCase() === 's' && sel && initData && initData.mode === 'screenshot') {
      e.preventDefault();
      document.getElementById('save-btn').click();
    } else if (
      e.key === 'Enter'
      && sel
      && initData
      && initData.mode === 'screenshot'
      && document.activeElement.tagName !== 'INPUT'
      && document.activeElement.tagName !== 'TEXTAREA'
    ) {
      e.preventDefault();
      document.getElementById('copy-btn').click();
    }
  });

  api.onStopCommand(() => {
    if (recRecorder && recRecorder.state !== 'inactive') recRecorder.stop();
  });
  if (typeof api.onControlCommand === 'function') {
    api.onControlCommand((action) => {
      if (action === 'toggle_pause') {
        void togglePauseRecording();
      } else if (action === 'pause' && recRecorder && recRecorder.state === 'recording') {
        void togglePauseRecording();
      } else if (action === 'resume' && recRecorder && recRecorder.state === 'paused') {
        void togglePauseRecording();
      } else if (action === 'stop' && recRecorder && recRecorder.state !== 'inactive') {
        recRecorder.stop();
      } else if (action === 'abort') {
        void abortActiveRecording();
      }
    });
  }
  api.onInit((data) => {
    initData = data;
    resizeCanvases();
    renderSwatches();
    updateActiveButtons();
    frozenImg = new Image();
    frozenImg.onload = () => {
      drawBg();
      redraw();
    };
    frozenImg.src = data.frozenFrameDataUrl;
  });
})();
