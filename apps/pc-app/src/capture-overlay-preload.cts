import { contextBridge, ipcRenderer } from 'electron';

// Strictly isolated preload for the ephemeral capture/annotation/recording overlay window.
// Exposes zero main-site cookies, auth tokens, Node APIs, or arbitrary filesystem access.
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

contextBridge.exposeInMainWorld('__IMCODES_CAPTURE_OVERLAY__', Object.freeze({
  onInit: (listener: (payload: unknown) => void) => {
    const wrapped = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on(OVERLAY_CHANNELS.init, wrapped);
    return () => {
      ipcRenderer.removeListener(OVERLAY_CHANNELS.init, wrapped);
    };
  },
  onStopCommand: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on(OVERLAY_CHANNELS.stopCommand, wrapped);
    return () => {
      ipcRenderer.removeListener(OVERLAY_CHANNELS.stopCommand, wrapped);
    };
  },
  onControlCommand: (listener: (action: string) => void) => {
    const wrapped = (_event: unknown, action: string) => listener(String(action ?? ''));
    ipcRenderer.on(OVERLAY_CHANNELS.controlCommand, wrapped);
    return () => {
      ipcRenderer.removeListener(OVERLAY_CHANNELS.controlCommand, wrapped);
    };
  },
  close: () => ipcRenderer.invoke(OVERLAY_CHANNELS.close),
  copyPng: (pngBase64: string) => ipcRenderer.invoke(OVERLAY_CHANNELS.copyPng, pngBase64),
  copyText: (text: string) => ipcRenderer.invoke(OVERLAY_CHANNELS.copyText, text),
  copyVideo: (filePath: string) => ipcRenderer.invoke(OVERLAY_CHANNELS.copyVideo, { filePath }),
  savePng: (pngBase64: string, defaultName: string) =>
    ipcRenderer.invoke(OVERLAY_CHANNELS.savePng, { pngBase64, defaultName }),
  saveVideo: (filePath: string, defaultName: string) =>
    ipcRenderer.invoke(OVERLAY_CHANNELS.saveVideo, { filePath, defaultName }),
  ocr: (pngBase64: string) => ipcRenderer.invoke(OVERLAY_CHANNELS.ocr, { pngBase64 }),
  translate: (text: string, targetLang?: string) =>
    ipcRenderer.invoke(OVERLAY_CHANNELS.translate, { text, targetLang }),
  getCapabilities: (query?: { targetLang?: string; sourceLang?: string; sourceText?: string }) =>
    ipcRenderer.invoke(OVERLAY_CHANNELS.getCapabilities, query),
  deliver: (req: unknown) => ipcRenderer.invoke(OVERLAY_CHANNELS.deliver, req),
  recordingOpen: (ext: 'mp4' | 'webm') => ipcRenderer.invoke(OVERLAY_CHANNELS.recordingOpen, { ext }),
  recordingChunk: (streamId: string, bytes: Uint8Array) =>
    ipcRenderer.invoke(OVERLAY_CHANNELS.recordingChunk, { streamId, bytes }),
  recordingFinish: (streamId: string) => ipcRenderer.invoke(OVERLAY_CHANNELS.recordingFinish, { streamId }),
  recordingAbort: (streamId: string) => ipcRenderer.invoke(OVERLAY_CHANNELS.recordingAbort, { streamId }),
  setRecordingState: (active: boolean, opts?: { paused?: boolean; allowMic?: boolean; allowDisplay?: boolean; insideCrop?: boolean }) =>
    ipcRenderer.invoke(OVERLAY_CHANNELS.recordingState, {
      active,
      paused: Boolean(opts?.paused),
      allowMic: Boolean(opts?.allowMic),
      allowDisplay: Boolean(opts?.allowDisplay),
      insideCrop: Boolean(opts?.insideCrop),
    }),
  setClickThrough: (ignore: boolean) => ipcRenderer.invoke(OVERLAY_CHANNELS.setClickThrough, { ignore }),
}));
