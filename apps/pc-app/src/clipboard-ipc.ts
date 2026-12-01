import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export const PC_APP_CLIPBOARD_CHANNELS = Object.freeze({
  writeText: 'imcodes:pc-clipboard:write-text',
} as const);

/** Bounded plain-text clipboard write cap (covers 12KB remote updates, 64KB paste payloads, and normal UI copies). */
export const PC_APP_CLIPBOARD_MAX_TEXT_BYTES = 256 * 1024;

export interface PcAppClipboardControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  writeText?: (text: string) => void;
  maxTextBytes?: number;
}

export interface PcAppClipboardController {
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
}

/**
 * Expose a write-only native clipboard IPC bridge strictly scoped to the active
 * trusted main-window origin. Reading remains gated by standard Chromium/OS boundaries.
 */
export function createPcAppClipboardController(
  deps: PcAppClipboardControllerDeps,
): PcAppClipboardController {
  const maxTextBytes = Math.max(1, deps.maxTextBytes ?? PC_APP_CLIPBOARD_MAX_TEXT_BYTES);
  let registeredIpc: PcAppIpcMainLike | null = null;

  const handleWriteText = async (event: PcAppIpcInvokeEventLike, text: unknown): Promise<boolean> => {
    if (!deps.isTrustedSender(event)) {
      return false;
    }
    if (typeof text !== 'string' || text.length === 0 || text.length > maxTextBytes) {
      return false;
    }
    if (Buffer.byteLength(text, 'utf8') > maxTextBytes) {
      return false;
    }
    if (typeof deps.writeText !== 'function') {
      return false;
    }
    try {
      deps.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    ipcMain.removeHandler?.(PC_APP_CLIPBOARD_CHANNELS.writeText);
    if (registeredIpc === ipcMain) {
      registeredIpc = null;
    }
  };

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (registeredIpc && registeredIpc !== ipcMain) {
      unregisterIpc(registeredIpc);
    }
    ipcMain.removeHandler?.(PC_APP_CLIPBOARD_CHANNELS.writeText);
    ipcMain.handle(PC_APP_CLIPBOARD_CHANNELS.writeText, handleWriteText);
    registeredIpc = ipcMain;
  };

  return {
    registerIpc,
    unregisterIpc,
  };
}
