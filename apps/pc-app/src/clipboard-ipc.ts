import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export const PC_APP_CLIPBOARD_CHANNELS = Object.freeze({
  writeText: 'imcodes:pc-clipboard:write-text',
  readText: 'imcodes:pc-clipboard:read-text',
} as const);

/** Bounded plain-text clipboard cap (covers 12KB remote updates, 64KB paste payloads, and normal UI copies/pastes). */
export const PC_APP_CLIPBOARD_MAX_TEXT_BYTES = 256 * 1024;

export interface PcAppClipboardControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  writeText?: (text: string) => Promise<void> | void;
  readText?: () => Promise<string> | string;
  maxTextBytes?: number;
}

export interface PcAppClipboardController {
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
}

/**
 * Expose native clipboard read/write IPC bridges strictly scoped to the active
 * trusted top-level main-window origin and bounded by `maxTextBytes`.
 * `readText` returns `""` for an empty clipboard and `null` when untrusted, unavailable, throwing, or over the byte cap.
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
      await deps.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  const handleReadText = async (event: PcAppIpcInvokeEventLike): Promise<string | null> => {
    if (!deps.isTrustedSender(event)) {
      return null;
    }
    if (typeof deps.readText !== 'function') {
      return null;
    }
    try {
      const text = await deps.readText();
      if (typeof text !== 'string') {
        return null;
      }
      if (text.length === 0) {
        return '';
      }
      if (text.length > maxTextBytes || Buffer.byteLength(text, 'utf8') > maxTextBytes) {
        return null;
      }
      return text;
    } catch {
      return null;
    }
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    ipcMain.removeHandler?.(PC_APP_CLIPBOARD_CHANNELS.writeText);
    ipcMain.removeHandler?.(PC_APP_CLIPBOARD_CHANNELS.readText);
    if (registeredIpc === ipcMain) {
      registeredIpc = null;
    }
  };

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (registeredIpc && registeredIpc !== ipcMain) {
      unregisterIpc(registeredIpc);
    }
    ipcMain.removeHandler?.(PC_APP_CLIPBOARD_CHANNELS.writeText);
    ipcMain.removeHandler?.(PC_APP_CLIPBOARD_CHANNELS.readText);
    ipcMain.handle(PC_APP_CLIPBOARD_CHANNELS.writeText, handleWriteText);
    ipcMain.handle(PC_APP_CLIPBOARD_CHANNELS.readText, handleReadText);
    registeredIpc = ipcMain;
  };

  return {
    registerIpc,
    unregisterIpc,
  };
}
