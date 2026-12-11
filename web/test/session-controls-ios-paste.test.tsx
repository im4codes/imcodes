/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import type { SessionInfo } from '../src/types.js';

const { pluginMocks, uploadMocks } = vi.hoisted(() => ({
  pluginMocks: {
    nativeIos: true,
    supported: true,
    isSupported: vi.fn<() => Promise<{ supported?: boolean }>>(),
    syncOverlay: vi.fn<(opts: Record<string, unknown>) => Promise<{ ok?: boolean; visible?: boolean }>>(),
    hideOverlay: vi.fn<(opts?: { ownerId?: string }) => Promise<{ ok?: boolean }>>(),
    listener: null as ((payload: unknown) => void) | null,
    removeListener: vi.fn<() => Promise<void>>(),
  },
  uploadMocks: {
    uploadFileWithDirectFallback: vi.fn(),
    prewarmDirectFileLease: vi.fn(() => undefined),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'session.paste') return 'Paste';
      if (key === 'session.paste_empty') return 'Clipboard is empty';
      if (key === 'session.paste_unavailable') return 'Cannot read clipboard';
      if (key === 'upload.file_too_large') return `File too large (max ${String(opts?.max ?? '')}MB)`;
      return key;
    },
  }),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => pluginMocks.nativeIos,
    getPlatform: () => (pluginMocks.nativeIos ? 'ios' : 'web'),
    isPluginAvailable: () => pluginMocks.nativeIos,
  },
  registerPlugin: (name: string) => {
    if (name === 'NativePasteControl') {
      return {
        isSupported: () => pluginMocks.isSupported(),
        syncOverlay: (opts: Record<string, unknown>) => pluginMocks.syncOverlay(opts),
        hideOverlay: (opts?: { ownerId?: string }) => pluginMocks.hideOverlay(opts),
        addListener: async (_event: string, fn: (payload: unknown) => void) => {
          pluginMocks.listener = fn;
          return { remove: pluginMocks.removeListener };
        },
      };
    }
    return { start: async () => ({ started: true }), stop: async () => {} };
  },
}));

vi.mock('../src/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/direct-file-transfer.js')>();
  return {
    ...actual,
    prewarmDirectFileLease: uploadMocks.prewarmDirectFileLease,
    uploadFileWithDirectFallback: (...args: Parameters<typeof actual.uploadFileWithDirectFallback>) => (
      uploadMocks.uploadFileWithDirectFallback(...args)
    ),
  };
});

vi.mock('../src/components/QuickInputPanel.js', () => ({
  QuickInputPanel: () => null,
  EMPTY_QUICK_DATA: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  getNavigableHistory: () => [],
}));

vi.mock('../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: () => null,
}));

vi.mock('../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

vi.mock('../src/components/AtPicker.js', () => ({
  AtPicker: () => null,
}));

vi.mock('../src/components/file-browser-lazy.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../src/api.js', () => ({
  ApiError: class ApiError extends Error {
    constructor(public status: number, public code: string) {
      super(code);
    }
  },
  uploadFile: vi.fn(),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  getUserPref: vi.fn().mockResolvedValue(null),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  fetchSupervisorDefaults: vi.fn().mockResolvedValue(null),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  saveSessionSupervisorDefaults: async (_s: string, _n: string, v: unknown) => v,
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: vi.fn().mockResolvedValue(null),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  onUserPrefChanged: vi.fn(() => () => {}),
}));

import { SessionControls } from '../src/components/SessionControls.js';
import { resetIosPasteControlStateForTests } from '../src/util/ios-paste-control.js';

function setGlobalCapacitor(nativeIos: boolean) {
  pluginMocks.nativeIos = nativeIos;
  (globalThis as { Capacitor?: unknown }).Capacitor = {
    isNativePlatform: () => nativeIos,
    getPlatform: () => (nativeIos ? 'ios' : 'web'),
    isPluginAvailable: () => nativeIos,
  };
}

function makeWs() {
  return {
    connected: true,
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendInput: vi.fn(),
    sendResize: vi.fn(),
    subSessionSetModel: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    fsListDir: vi.fn(),
  };
}

function makeSession(name = 'deck_demo_brain'): SessionInfo {
  return {
    name,
    project: 'demo',
    role: 'brain',
    agentType: 'claude-code',
    state: 'idle',
    projectDir: '/tmp/demo',
  };
}

function makeQuickData() {
  return {
    data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
    recordHistory: vi.fn(),
    refresh: vi.fn(),
  };
}

describe('SessionControls iOS native UIPasteControl overlay', () => {
  beforeEach(() => {
    resetIosPasteControlStateForTests();
    setGlobalCapacitor(true);
    pluginMocks.supported = true;
    pluginMocks.isSupported.mockReset().mockImplementation(async () => ({ supported: pluginMocks.supported }));
    pluginMocks.syncOverlay.mockReset().mockResolvedValue({ ok: true, visible: true });
    pluginMocks.hideOverlay.mockReset().mockResolvedValue({ ok: true });
    pluginMocks.listener = null;
    pluginMocks.removeListener.mockReset().mockResolvedValue(undefined);
    uploadMocks.uploadFileWithDirectFallback.mockReset().mockResolvedValue({
      attachment: { id: 'att-1', name: 'shot.png', size: 10, mimeType: 'image/png' },
    });

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      return setTimeout(() => cb(0), 0) as unknown as number;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn(() => false),
    });
  });

  afterEach(() => {
    cleanup();
    setGlobalCapacitor(false);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('syncs overlay geometry on iOS 16+, routes text/file/empty nativePaste events, and hides on occlusion', async () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-ios-1"
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
      />,
    );

    const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    pasteBtn.getBoundingClientRect = () => new DOMRect(290, 770, 28, 28);
    let occluded = false;
    const modal = document.createElement('div');
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => (occluded ? modal : pasteBtn),
    });

    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalled());
    const firstSync = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    const ownerId = String(firstSync.ownerId);
    expect(ownerId).toMatch(/^composer-paste-/);
    expect(firstSync.visible).toBe(true);
    expect(firstSync.x).toBe(290);
    expect(firstSync.y).toBe(770);
    expect(firstSync.width).toBe(28);
    expect(firstSync.height).toBe(28);
    expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBe('active');
    expect((pasteBtn.querySelector('svg') as SVGElement).style.opacity).toBe('0');

    // Text paste event for matching ownerId inserts into composer
    await waitFor(() => expect(pluginMocks.listener).toBeTypeOf('function'));
    await act(async () => {
      pluginMocks.listener?.({ ownerId, kind: 'text', text: 'ios one-tap paste' });
    });
    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.textContent).toBe('ios one-tap paste');

    // Event for another ownerId is ignored
    await act(async () => {
      pluginMocks.listener?.({ ownerId: 'other-owner', kind: 'text', text: 'wrong-owner' });
    });
    expect(input.textContent).toBe('ios one-tap paste');

    // Empty clipboard shows existing warning
    await act(async () => {
      pluginMocks.listener?.({ ownerId, kind: 'empty' });
    });
    expect(screen.getByText('Clipboard is empty')).toBeTruthy();

    // Oversize file shows upload.file_too_large warning
    await act(async () => {
      pluginMocks.listener?.({ ownerId, kind: 'empty', error: 'file_too_large' });
    });
    expect(screen.getByText('File too large (max 50MB)')).toBeTruthy();

    // Image file triggers attachment upload pipeline
    const pngBase64 = Buffer.from('png-image-bytes').toString('base64');
    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        kind: 'files',
        files: [{ name: 'shot.png', mimeType: 'image/png', base64: pngBase64 }],
      });
    });
    await waitFor(() => expect(uploadMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));

    // Occlusion by external modal/backdrop immediately hides native overlay and restores SVG icon
    occluded = true;
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 15));
    });
    await waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId }));
    expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBeNull();
    expect((pasteBtn.querySelector('svg') as SVGElement).style.opacity).toBe('');

    // Unmount leaves no stale overlay
    view.unmount();
  });

  it('drops stale nativePaste if session changes and stays inactive on unsupported platforms', async () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-ios-switch"
        activeSession={makeSession('sess-a')}
        quickData={makeQuickData() as any}
      />,
    );
    const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    pasteBtn.getBoundingClientRect = () => new DOMRect(290, 770, 28, 28);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => pasteBtn,
    });

    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalled());
    const ownerId = String((pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>).ownerId);

    // Rerender disabled -> hides overlay
    view.rerender(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-ios-switch"
        activeSession={null}
        quickData={makeQuickData() as any}
      />,
    );
    await waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId }));
    view.unmount();

    // Unsupported platform / iOS < 16 never activates native overlay
    resetIosPasteControlStateForTests();
    pluginMocks.syncOverlay.mockClear();
    pluginMocks.supported = false;
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-old-ios"
        activeSession={makeSession('sess-old')}
        quickData={makeQuickData() as any}
      />,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(pluginMocks.syncOverlay).not.toHaveBeenCalled();
    expect(screen.getByTestId('composer-paste-btn').getAttribute('data-native-paste-overlay')).toBeNull();
  });
});
