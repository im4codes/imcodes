/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { SessionInfo } from '../src/types.js';

const { pluginMocks, uploadMocks } = vi.hoisted(() => ({
  pluginMocks: {
    nativeIos: true,
    supported: true,
    isSupported: vi.fn<() => Promise<{ supported?: boolean }>>(),
    syncOverlay: vi.fn<(opts: Record<string, unknown>) => Promise<{ ok?: boolean; visible?: boolean }>>(),
    hideOverlay: vi.fn<(opts?: { ownerId?: string; preserveInFlight?: boolean }) => Promise<{ ok?: boolean; currentOwnerId?: string | null; stateVersion?: number }>>(),
    listener: null as ((payload: unknown) => void) | null,
    listeners: new Map<string, (payload: unknown) => void>(),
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
        addListener: async (event: string, fn: (payload: unknown) => void) => {
          pluginMocks.listeners.set(event, fn);
          if (event === 'nativePaste') {
            pluginMocks.listener = fn;
          }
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
    pluginMocks.listeners.clear();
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
    document.documentElement.style.zoom = '';
    document.documentElement.style.removeProperty('--imcodes-ui-zoom');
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
    const sync1 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    const ownerId = String(sync1.ownerId);
    expect(ownerId).toMatch(/^composer-paste-/);
    expect(sync1.visible).toBe(true);
    await waitFor(() => expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect((pasteBtn.querySelector('svg') as SVGElement).style.opacity).toBe('0');

    // Text paste event for matching ownerId + scopeEpoch + pasteSeq
    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: sync1.scopeEpoch,
        pasteSeq: sync1.pasteSeq,
        kind: 'text',
        text: 'ios one-tap paste',
      });
    });
    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.textContent).toBe('ios one-tap paste');

    // Re-sync issues bumped pasteSeq; old pasteSeq from earlier tap is rejected (out-of-order protection)
    await waitFor(() => expect(pluginMocks.syncOverlay.mock.calls.length).toBeGreaterThanOrEqual(2));
    const sync2 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(sync2.pasteSeq).not.toBe(sync1.pasteSeq);
    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: sync1.scopeEpoch,
        pasteSeq: sync1.pasteSeq,
        kind: 'text',
        text: 'out-of-order-stale',
      });
    });
    expect(input.textContent).toBe('ios one-tap paste');

    // Event for another ownerId is ignored
    await act(async () => {
      pluginMocks.listener?.({
        ownerId: 'other-owner',
        scopeEpoch: sync2.scopeEpoch,
        pasteSeq: sync2.pasteSeq,
        kind: 'text',
        text: 'wrong-owner',
      });
    });
    expect(input.textContent).toBe('ios one-tap paste');

    // Empty clipboard shows existing warning
    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: sync2.scopeEpoch,
        pasteSeq: sync2.pasteSeq,
        kind: 'empty',
      });
    });
    expect(screen.getByText('Clipboard is empty')).toBeTruthy();

    await waitFor(() => expect(pluginMocks.syncOverlay.mock.calls.length).toBeGreaterThanOrEqual(3));
    const sync3 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: sync3.scopeEpoch,
        pasteSeq: sync3.pasteSeq,
        kind: 'empty',
        error: 'file_too_large',
      });
    });
    expect(screen.getByText('File too large (max 50MB)')).toBeTruthy();

    // Image file triggers attachment upload pipeline
    await waitFor(() => expect(pluginMocks.syncOverlay.mock.calls.length).toBeGreaterThanOrEqual(4));
    const sync4 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    const pngBase64 = Buffer.from('png-image-bytes').toString('base64');
    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: sync4.scopeEpoch,
        pasteSeq: sync4.pasteSeq,
        kind: 'files',
        files: [{ name: 'shot.png', mimeType: 'image/png', base64: pngBase64 }],
      });
    });
    await waitFor(() => expect(uploadMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));

    // Wait for next sync, then occlude and deliver late event AFTER hide -> must drop cleanly
    await waitFor(() => expect(pluginMocks.syncOverlay.mock.calls.length).toBeGreaterThanOrEqual(5));
    const sync5 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    occluded = true;
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 15));
    });
    await waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId }));
    expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBeNull();
    expect((pasteBtn.querySelector('svg') as SVGElement).style.opacity).toBe('');

    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: sync5.scopeEpoch,
        pasteSeq: sync5.pasteSeq,
        kind: 'text',
        text: 'late-after-hide',
      });
    });
    expect(input.textContent).toBe('ios one-tap paste');

    view.unmount();
  });

  it('rejects late A->B session-switch text/file paste when both A and B are enabled, and rejects unconfirmed/transferred SVG hiding', async () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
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
    const syncA = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    const ownerId = String(syncA.ownerId);

    // Switch from enabled Session A to enabled Session B and wait for B sync
    view.rerender(
      <SessionControls
        ws={ws as any}
        serverId="srv-ios-switch"
        activeSession={makeSession('sess-b')}
        quickData={makeQuickData() as any}
      />,
    );
    await waitFor(() => {
      const latest = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(latest?.scopeEpoch).not.toBe(syncA.scopeEpoch);
    });
    const syncB = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;

    // Late text & file payloads started in Session A MUST NOT touch enabled Session B
    const pngBase64 = Buffer.from('png-from-a').toString('base64');
    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: syncA.scopeEpoch,
        pasteSeq: syncA.pasteSeq,
        kind: 'text',
        text: 'clipboard started in A',
      });
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: syncA.scopeEpoch,
        pasteSeq: syncA.pasteSeq,
        kind: 'files',
        files: [{ name: 'a.png', mimeType: 'image/png', base64: pngBase64 }],
      });
    });
    const inputB = screen.getByRole('textbox') as HTMLDivElement;
    expect(inputB.textContent).toBe('');
    expect(uploadMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    // Matching Session B payload succeeds
    await act(async () => {
      pluginMocks.listener?.({
        ownerId,
        scopeEpoch: syncB.scopeEpoch,
        pasteSeq: syncB.pasteSeq,
        kind: 'text',
        text: 'valid in B',
      });
    });
    expect(inputB.textContent).toBe('valid in B');
    view.unmount();

    // Dual visible composers A & B: confirming B restores A's HTML SVG fallback, settles quietly,
    // transfers only on explicit focusin, and re-arbitrates immediately on owner occlusion.
    resetIosPasteControlStateForTests();
    pluginMocks.syncOverlay.mockReset().mockResolvedValue({ ok: true, visible: true });
    pluginMocks.hideOverlay.mockReset().mockResolvedValue({ ok: true });
    const dual = render(
      <div>
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-dual-a"
          activeSession={makeSession('dual-a')}
          quickData={makeQuickData() as any}
        />
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-dual-b"
          activeSession={makeSession('dual-b')}
          quickData={makeQuickData() as any}
        />
      </div>,
    );
    const [inputA, inputB2] = screen.getAllByRole('textbox') as HTMLDivElement[];
    const [btnA, btnB] = screen.getAllByTestId('composer-paste-btn') as HTMLButtonElement[];
    let dualAOccluded = false;
    let dualBOccluded = false;
    btnA.getBoundingClientRect = () => new DOMRect(100, 770, 28, 28);
    btnB.getBoundingClientRect = () => new DOMRect(300, 770, 28, 28);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (x: number) => {
        if (x < 200) return dualAOccluded ? null : btnA;
        return dualBOccluded ? null : btnB;
      },
    });

    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      const aActive = btnA.getAttribute('data-native-paste-overlay') === 'active';
      const bActive = btnB.getAttribute('data-native-paste-overlay') === 'active';
      // Only ONE composer holds the active native overlay; the other retains its HTML fallback icon
      expect(Number(aActive) + Number(bActive)).toBe(1);
    });
    expect((btnA.querySelector('svg') as SVGElement).style.opacity).toBe('');
    expect((btnB.querySelector('svg') as SVGElement).style.opacity).toBe('0');

    // Quiescence for 150ms + passive resize/body mutation: zero takeover ping-pong
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      const decoy = document.createElement('div');
      document.body.appendChild(decoy);
      decoy.remove();
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2);
    expect(btnB.getAttribute('data-native-paste-overlay')).toBe('active');
    expect((btnA.querySelector('svg') as SVGElement).style.opacity).toBe('');

    // Explicit focusin on composer A transfers ownership cleanly and settles
    await act(async () => {
      inputA.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(3);
    expect(btnA.getAttribute('data-native-paste-overlay')).toBe('active');
    expect((btnA.querySelector('svg') as SVGElement).style.opacity).toBe('0');
    expect(btnB.getAttribute('data-native-paste-overlay')).toBeNull();
    expect((btnB.querySelector('svg') as SVGElement).style.opacity).toBe('');

    // Occluding active owner A immediately hides A and re-arbitrates native overlay to visible B
    dualAOccluded = true;
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 40));
    });
    await waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalled());
    await waitFor(() => expect(btnB.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect(btnA.getAttribute('data-native-paste-overlay')).toBeNull();
    expect((btnA.querySelector('svg') as SVGElement).style.opacity).toBe('');
    expect((btnB.querySelector('svg') as SVGElement).style.opacity).toBe('0');

    // Counterexample: while A is mounted in native and B's explicit focusin claim is still pending,
    // occluding A + resize MUST still dispatch hideOverlay({ ownerId: A }) without cancelling B's claim!
    dualAOccluded = false;
    dualBOccluded = false;
    await act(async () => {
      inputA.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
    });
    await waitFor(() => expect(btnA.getAttribute('data-native-paste-overlay')).toBe('active'));
    const ownerAId = String(pluginMocks.syncOverlay.mock.calls.at(-1)?.[0]?.ownerId);
    let resolvePendingBClaim!: (res: { ok: boolean; visible: boolean }) => void;
    const syncsBeforePendingB = pluginMocks.syncOverlay.mock.calls.length;
    pluginMocks.syncOverlay.mockImplementationOnce(() => new Promise((r) => {
      resolvePendingBClaim = r;
    }));
    await act(async () => {
      inputB2.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(pluginMocks.syncOverlay.mock.calls.length).toBe(syncsBeforePendingB + 1));
    pluginMocks.hideOverlay.mockClear();
    dualAOccluded = true;
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 40));
    });
    await waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: ownerAId }));
    // Resolving B's claim still succeeds cleanly
    await act(async () => {
      resolvePendingBClaim({ ok: true, visible: true });
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(btnB.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect(btnA.getAttribute('data-native-paste-overlay')).toBeNull();
    dual.unmount();

    // Sync failure / visible:false keeps HTML icon visible; subsequent retry recovers
    resetIosPasteControlStateForTests();
    pluginMocks.syncOverlay.mockReset().mockResolvedValueOnce({ ok: true, visible: false });
    const failView = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-fail-retry"
        activeSession={makeSession('fail-retry')}
        quickData={makeQuickData() as any}
      />,
    );
    const failBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    failBtn.getBoundingClientRect = () => new DOMRect(290, 770, 28, 28);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => failBtn,
    });
    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1));
    expect(failBtn.getAttribute('data-native-paste-overlay')).toBeNull();
    expect((failBtn.querySelector('svg') as SVGElement).style.opacity).toBe('');

    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: true });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 15));
    });
    await waitFor(() => expect(failBtn.getAttribute('data-native-paste-overlay')).toBe('active'));
    failView.unmount();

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

  it('resyncs native overlay geometry immediately when imcodes:uiScaleChanged updates CSS zoom <= 95%', async () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-zoom-sync"
        activeSession={makeSession('sess-zoom')}
        quickData={makeQuickData() as any}
      />,
    );

    const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    Object.defineProperty(pasteBtn, 'offsetWidth', { configurable: true, value: 28 });
    Object.defineProperty(pasteBtn, 'offsetHeight', { configurable: true, value: 28 });
    let currentRect = new DOMRect(300, 770, 28, 28);
    pasteBtn.getBoundingClientRect = () => currentRect;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => pasteBtn,
    });

    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1));
    const initialSync = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(initialSync.width).toBe(28);
    expect(initialSync.height).toBe(28);

    // Simulate mobile scale change to 85% via UI_SCALE_EVENT (zoom = 0.85 -> 23.8x23.8 button rect)
    document.documentElement.style.zoom = '0.85';
    document.documentElement.style.setProperty('--imcodes-ui-zoom', '0.85');
    currentRect = new DOMRect(315, 785, 23.8, 23.8);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('imcodes:uiScaleChanged', { detail: { scale: 85, zoom: 0.85 } }));
      await new Promise((r) => setTimeout(r, 20));
    });

    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2));
    const zoomedSync = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(zoomedSync.x).toBeCloseTo(315, 2);
    expect(zoomedSync.y).toBeCloseTo(785, 2);
    expect(zoomedSync.width).toBeCloseTo(23.8, 2);
    expect(zoomedSync.height).toBeCloseTo(23.8, 2);

    // Verify paste still routes cleanly at updated pasteSeq
    await act(async () => {
      pluginMocks.listener?.({
        ownerId: String(zoomedSync.ownerId),
        scopeEpoch: zoomedSync.scopeEpoch,
        pasteSeq: zoomedSync.pasteSeq,
        kind: 'text',
        text: 'pasted-at-85',
      });
    });
    expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('pasted-at-85');
    view.unmount();
  });

  it('arbitrates single native UIPasteControl between Shell terminal-paste-btn and composer-paste-btn without contention', async () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        serverId="srv-shell-ios"
        activeSession={{ ...makeSession('deck_sh_ios'), agentType: 'shell' }}
        quickData={makeQuickData() as any}
      />,
    );

    const terminalBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;
    const composerBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    const composerInput = screen.getByRole('textbox') as HTMLDivElement;
    terminalBtn.getBoundingClientRect = () => new DOMRect(60, 720, 28, 28);
    composerBtn.getBoundingClientRect = () => new DOMRect(290, 770, 28, 28);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (x: number) => (x < 150 ? terminalBtn : composerBtn),
    });

    // Initially unfocused composer: terminal-paste-btn owns UIPasteControl cleanly (only 1 sync call, no ping-pong)
    await waitFor(() => expect(terminalBtn.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect(composerBtn.getAttribute('data-native-paste-overlay')).toBeNull();
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);
    const termSync = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(String(termSync.ownerId)).toMatch(/^terminal-paste-/);

    // nativePaste delivers text directly to ws.sendInput
    await act(async () => {
      pluginMocks.listener?.({
        ownerId: String(termSync.ownerId),
        scopeEpoch: termSync.scopeEpoch,
        pasteSeq: termSync.pasteSeq,
        kind: 'text',
        text: 'uname -a\n',
      });
    });
    expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_ios', 'uname -a\n');
    expect(composerInput.textContent).toBe('');

    // Non-text files delivered to terminal-paste-btn are rejected cleanly without upload/PTY write
    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2));
    const termSync2 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    const pngBase64 = Buffer.from('png').toString('base64');
    ws.sendInput.mockClear();
    await act(async () => {
      pluginMocks.listener?.({
        ownerId: String(termSync2.ownerId),
        scopeEpoch: termSync2.scopeEpoch,
        pasteSeq: termSync2.pasteSeq,
        kind: 'files',
        files: [{ name: 'shot.png', mimeType: 'image/png', base64: pngBase64 }],
      });
    });
    expect(ws.sendInput).not.toHaveBeenCalled();
    expect(uploadMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
    expect(screen.getByText('session.paste_text_only')).toBeTruthy();

    // Focusing composer transfers native UIPasteControl ownership to composer-paste-btn
    await act(async () => {
      fireEvent(composerInput, new FocusEvent('focusin', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(composerBtn.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect(terminalBtn.getAttribute('data-native-paste-overlay')).toBeNull();

    // Blurring composer returns native UIPasteControl ownership to terminal-paste-btn
    await act(async () => {
      fireEvent(composerInput, new FocusEvent('focusout', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(terminalBtn.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect(composerBtn.getAttribute('data-native-paste-overlay')).toBeNull();

    // Switching to read-only viewer disables terminal-paste-btn and hides overlay
    view.rerender(
      <SessionControls
        ws={ws as any}
        serverId="srv-shell-ios"
        activeSession={{
          ...makeSession('deck_sh_ios'),
          agentType: 'shell',
          sharedState: { status: 'active', effectiveRole: 'viewer', targetKind: 'session', outgoing: false } as any,
        }}
        quickData={makeQuickData() as any}
      />,
    );
    await waitFor(() => expect(terminalBtn.getAttribute('data-native-paste-overlay')).toBeNull());
    expect(terminalBtn.disabled).toBe(true);
    view.unmount();
  });

  it('re-syncs native overlay coordinates to bottom trailing bar when entering and exiting mobile multiline at 95% CSS zoom', async () => {
    document.documentElement.style.zoom = '0.95';
    document.documentElement.style.setProperty('--imcodes-ui-zoom', '0.95');
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-multi-paste"
        activeSession={makeSession('sess-multi-paste')}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    Object.defineProperty(pasteBtn, 'offsetWidth', { configurable: true, value: 28 });
    Object.defineProperty(pasteBtn, 'offsetHeight', { configurable: true, value: 28 });
    let currentRect = new DOMRect(300, 760, 26.6, 26.6);
    pasteBtn.getBoundingClientRect = () => currentRect;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => pasteBtn,
    });

    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1));

    // Enter multiline: trailing actions move to bottom bar -> pasteBtn shifts down to y=796
    let scrollHeight = 48;
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    currentRect = new DOMRect(272, 796, 26.6, 26.6);
    await act(async () => {
      input.textContent = 'line one\nline two';
      fireEvent.input(input);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(view.container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    await waitFor(() => {
      const last = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(last?.x).toBeCloseTo(272, 2);
      expect(last?.y).toBeCloseTo(796, 2);
    });

    // Clear back to empty: exits multiline and re-syncs single-line pasteBtn position
    scrollHeight = 24;
    currentRect = new DOMRect(300, 760, 26.6, 26.6);
    await act(async () => {
      input.textContent = '';
      fireEvent.input(input);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(view.container.querySelector('.controls-mobile-multiline')).toBeNull();
    await waitFor(() => {
      const last = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(last?.x).toBeCloseTo(300, 2);
      expect(last?.y).toBeCloseTo(760, 2);
    });
    view.unmount();
  });

  it('recovers overlay after willResignActive/didBecomeActive, preserves in-flight paste across transient blur/resign, drops on background, and forces resync for older iOS binaries', async () => {
    let swiftStateVersion = 0;
    pluginMocks.syncOverlay.mockImplementation(async (opts) => ({
      ok: true,
      visible: true,
      currentOwnerId: String(opts.ownerId),
      stateVersion: ++swiftStateVersion,
    }));
    pluginMocks.hideOverlay.mockImplementation(async () => ({
      ok: true,
      currentOwnerId: null,
      stateVersion: ++swiftStateVersion,
    }));

    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-ios-bg"
        activeSession={makeSession('sess-bg')}
        quickData={makeQuickData() as any}
      />,
    );

    const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    pasteBtn.getBoundingClientRect = () => new DOMRect(290, 770, 28, 28);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => pasteBtn,
    });

    await waitFor(() => expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBe('active'));
    const sync1 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    const ownerId = String(sync1.ownerId);

    // 1. Native willResignActive hides overlay SVG immediately AND clears dedupe cache,
    // blocks ordinary layout/resize syncs while suspended, AND preserves an already-started
    // in-flight paste tap for the exact same session/owner.
    const callsBeforeResign = pluginMocks.syncOverlay.mock.calls.length;
    await act(async () => {
      pluginMocks.listeners.get('overlayStateChanged')?.({
        currentOwnerId: null,
        stateVersion: ++swiftStateVersion,
        reason: 'willResignActive',
      });
    });
    expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBeNull();
    expect((pasteBtn.querySelector('svg') as SVGElement).style.opacity).toBe('');

    // Ordinary resize while suspended MUST NOT re-mount native overlay!
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(pluginMocks.syncOverlay.mock.calls.length).toBe(callsBeforeResign);
    expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBeNull();

    // Transient window.blur also preserves the in-flight paste snapshot and forwards preserveInFlight: true
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });

    // In-flight nativePaste from the tap before willResignActive STILL delivers in one tap!
    // And the post-paste refresh inside handleNativePasteEventRef stays suspended until didBecomeActive!
    await act(async () => {
      pluginMocks.listeners.get('nativePaste')?.({
        ownerId,
        scopeEpoch: sync1.scopeEpoch,
        pasteSeq: sync1.pasteSeq,
        kind: 'text',
        text: 'in-flight-resign-paste',
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.textContent).toBe('in-flight-resign-paste');
    expect(pluginMocks.syncOverlay.mock.calls.length).toBe(callsBeforeResign);

    // 2. Returning via didBecomeActive re-syncs immediately with identical geometry (no resize/mutation/scroll needed)
    const callsBeforeActive = pluginMocks.syncOverlay.mock.calls.length;
    await act(async () => {
      pluginMocks.listeners.get('overlayStateChanged')?.({
        currentOwnerId: null,
        stateVersion: ++swiftStateVersion,
        reason: 'didBecomeActive',
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(pluginMocks.syncOverlay.mock.calls.length).toBeGreaterThan(callsBeforeActive));
    await waitFor(() => expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect((pasteBtn.querySelector('svg') as SVGElement).style.opacity).toBe('0');

    // 3. window.blur while active sends preserveInFlight: true and keeps in-flight tap deliverable
    const sync2 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    pluginMocks.hideOverlay.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });
    await waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({
      ownerId,
      preserveInFlight: true,
    }));
    expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBeNull();
    await act(async () => {
      pluginMocks.listeners.get('nativePaste')?.({
        ownerId,
        scopeEpoch: sync2.scopeEpoch,
        pasteSeq: sync2.pasteSeq,
        kind: 'text',
        text: '-after-blur',
      });
    });
    expect(input.textContent).toContain('-after-blur');

    // 4. Native didEnterBackground strictly invalidates pending paste (cannot leak after backgrounding)
    await waitFor(() => expect(pluginMocks.syncOverlay.mock.calls.length).toBeGreaterThan(callsBeforeActive + 1));
    const sync3 = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    await act(async () => {
      pluginMocks.listeners.get('overlayStateChanged')?.({
        currentOwnerId: null,
        stateVersion: ++swiftStateVersion,
        reason: 'didEnterBackground',
      });
    });
    expect(pasteBtn.getAttribute('data-native-paste-overlay')).toBeNull();
    const textBeforeBg = input.textContent;
    await act(async () => {
      pluginMocks.listeners.get('nativePaste')?.({
        ownerId,
        scopeEpoch: sync3.scopeEpoch,
        pasteSeq: sync3.pasteSeq,
        kind: 'text',
        text: 'leaked-after-bg',
      });
    });
    expect(input.textContent).toBe(textBeforeBg);

    // 5. Backwards compatibility (older iOS binary WITHOUT overlayStateChanged):
    // Returning via visibilitychange/focus/pageshow MUST force syncOverlay even when dedupe cache thinks it's active!
    view.unmount();
    resetIosPasteControlStateForTests();
    pluginMocks.syncOverlay.mockReset().mockResolvedValue({ ok: true, visible: true });
    pluginMocks.hideOverlay.mockReset().mockResolvedValue({ ok: true });
    const legacyView = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-ios-legacy"
        activeSession={makeSession('sess-legacy')}
        quickData={makeQuickData() as any}
      />,
    );
    const legacyBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    legacyBtn.getBoundingClientRect = () => new DOMRect(290, 770, 28, 28);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => legacyBtn,
    });
    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1));

    // Simulate older native app silently hiding on willResignActive (NO event sent to JS, NO window.blur!)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2));

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(3));

    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(4));
    legacyView.unmount();

    // 6. Dual visible composers: willResignActive -> didBecomeActive restores the PREVIOUSLY owning composer (no ping-pong / no steal)
    resetIosPasteControlStateForTests();
    let dualVer = 0;
    pluginMocks.syncOverlay.mockReset().mockImplementation(async (opts) => ({
      ok: true,
      visible: true,
      currentOwnerId: String(opts.ownerId),
      stateVersion: ++dualVer,
    }));
    pluginMocks.hideOverlay.mockReset().mockResolvedValue({ ok: true, currentOwnerId: null, stateVersion: ++dualVer });
    const dual = render(
      <div>
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-dual-lc-a"
          activeSession={makeSession('dual-lc-a')}
          quickData={makeQuickData() as any}
        />
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-dual-lc-b"
          activeSession={makeSession('dual-lc-b')}
          quickData={makeQuickData() as any}
        />
      </div>,
    );
    const [dualInputA, dualInputB] = screen.getAllByRole('textbox') as HTMLDivElement[];
    const [dualBtnA, dualBtnB] = screen.getAllByTestId('composer-paste-btn') as HTMLButtonElement[];
    let dualBOccluded = false;
    dualBtnA.getBoundingClientRect = () => new DOMRect(100, 770, 28, 28);
    dualBtnB.getBoundingClientRect = () => new DOMRect(300, 770, 28, 28);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (x: number) => {
        if (x < 200) return dualBtnA;
        return dualBOccluded ? null : dualBtnB;
      },
    });
    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2));
    // Explicitly claim the later-registered composer (dualBtnB) via focusin
    await act(async () => {
      dualInputB.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(dualBtnB.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect(dualBtnA.getAttribute('data-native-paste-overlay')).toBeNull();
    const priorDualOwnerId = String(pluginMocks.syncOverlay.mock.calls.at(-1)?.[0]?.ownerId);
    const syncsBeforeResign = pluginMocks.syncOverlay.mock.calls.length;
    await act(async () => {
      pluginMocks.listeners.get('overlayStateChanged')?.({
        currentOwnerId: null,
        stateVersion: ++dualVer,
        reason: 'willResignActive',
      });
    });
    expect(dualBtnA.getAttribute('data-native-paste-overlay')).toBeNull();
    expect(dualBtnB.getAttribute('data-native-paste-overlay')).toBeNull();

    // Ordinary resize while suspended must NOT re-mount either composer
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(pluginMocks.syncOverlay.mock.calls.length).toBe(syncsBeforeResign);

    // Realistic iOS transition: document.visibilityState flips to 'hidden' (and resize fires while hidden)
    // between willResignActive and didBecomeActive, then returns to 'visible' before didBecomeActive.
    const prevVisibilityDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(pluginMocks.syncOverlay.mock.calls.length).toBe(syncsBeforeResign);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(pluginMocks.syncOverlay.mock.calls.length).toBe(syncsBeforeResign);

    await act(async () => {
      pluginMocks.listeners.get('overlayStateChanged')?.({
        currentOwnerId: null,
        stateVersion: ++dualVer,
        reason: 'didBecomeActive',
      });
      await new Promise((r) => setTimeout(r, 150));
    });
    if (prevVisibilityDesc) {
      Object.defineProperty(document, 'visibilityState', prevVisibilityDesc);
    } else {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }
    // Only ONE syncOverlay call on resume, restoring the EXACT prior owner (dualBtnB) — not the first-registered one!
    expect(pluginMocks.syncOverlay.mock.calls.length).toBe(syncsBeforeResign + 1);
    expect(String(pluginMocks.syncOverlay.mock.calls.at(-1)?.[0]?.ownerId)).toBe(priorDualOwnerId);
    expect(dualBtnB.getAttribute('data-native-paste-overlay')).toBe('active');
    expect(dualBtnA.getAttribute('data-native-paste-overlay')).toBeNull();

    // Fallback: occlude dualBtnB during resign -> on didBecomeActive, dualBtnB hides/releases and dualBtnA acquires!
    dualBOccluded = true;
    const syncsBeforeFallback = pluginMocks.syncOverlay.mock.calls.length;
    await act(async () => {
      pluginMocks.listeners.get('overlayStateChanged')?.({
        currentOwnerId: null,
        stateVersion: ++dualVer,
        reason: 'willResignActive',
      });
      pluginMocks.listeners.get('overlayStateChanged')?.({
        currentOwnerId: null,
        stateVersion: ++dualVer,
        reason: 'didBecomeActive',
      });
      await new Promise((r) => setTimeout(r, 150));
    });
    await waitFor(() => expect(dualBtnA.getAttribute('data-native-paste-overlay')).toBe('active'));
    expect(dualBtnB.getAttribute('data-native-paste-overlay')).toBeNull();
    expect(pluginMocks.syncOverlay.mock.calls.length).toBe(syncsBeforeFallback + 1);
    expect(dualInputA).toBeTruthy();
    dual.unmount();
  });

  it('ignores non-overlay high-frequency mutations and ambient animationend events while still hiding immediately on modal occlusion', async () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-thermal-filter"
        activeSession={makeSession('sess-thermal')}
        quickData={makeQuickData() as any}
      />,
    );

    const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    pasteBtn.getBoundingClientRect = () => new DOMRect(300, 770, 28, 28);
    let occluded = false;
    const elementFromPointSpy = vi.fn(() => (occluded ? document.body : pasteBtn));
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: elementFromPointSpy,
    });

    await waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1));
    elementFromPointSpy.mockClear();

    // Build non-overlay high-frequency subtrees (clock, chat timeline, tab bar, usage footer)
    const clock = document.createElement('div');
    clock.className = 'daemon-local-clock';
    const chat = document.createElement('div');
    chat.className = 'chat-view';
    const footer = document.createElement('div');
    footer.className = 'session-usage-footer';
    document.body.append(clock, chat, footer);

    try {
      await act(async () => {
        const tickSpan = document.createElement('span');
        tickSpan.className = 'daemon-local-clock-digit';
        tickSpan.textContent = '9';
        clock.appendChild(tickSpan);

        const chatLine = document.createElement('div');
        chatLine.textContent = 'streaming chunk';
        chat.appendChild(chatLine);

        const statusDot = document.createElement('span');
        footer.appendChild(statusDot);

        const ev = new Event('animationend', { bubbles: true });
        Object.defineProperty(ev, 'animationName', { value: 'daemon-clock-tick' });
        tickSpan.dispatchEvent(ev);

        const marqueeEv = new Event('animationend', { bubbles: true });
        Object.defineProperty(marqueeEv, 'animationName', { value: 'tab-busy-marquee' });
        footer.dispatchEvent(marqueeEv);

        await new Promise((r) => setTimeout(r, 220));
      });

      // Zero spurious hit-test reflows from clock ticks, chat streaming, or ambient animations
      expect(elementFromPointSpy).not.toHaveBeenCalled();

      // Opening a modal dialog via DOM insertion MUST trigger an immediate occlusion check and hide the native overlay
      const modal = document.createElement('div');
      modal.setAttribute('role', 'dialog');
      occluded = true;
      await act(async () => {
        document.body.appendChild(modal);
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(elementFromPointSpy).toHaveBeenCalled();
      expect(pluginMocks.hideOverlay).toHaveBeenCalled();
      modal.remove();

      // Already-mounted node toggling role="dialog" (and removing it) MUST trigger immediate occlusion check & hide
      const existingNode = document.createElement('div');
      document.body.appendChild(existingNode);
      occluded = false;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      pluginMocks.hideOverlay.mockClear();
      elementFromPointSpy.mockClear();
      occluded = true;
      await act(async () => {
        existingNode.setAttribute('role', 'dialog');
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(elementFromPointSpy).toHaveBeenCalled();
      expect(pluginMocks.hideOverlay).toHaveBeenCalled();
      existingNode.remove();
    } finally {
      clock.remove();
      chat.remove();
      footer.remove();
      view.unmount();
    }
  });

  it('detaches paste overlay observers and ignores modal/scroll when keyboardActive is false', async () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-hidden-keepalive"
        activeSession={makeSession('sess-hidden')}
        quickData={makeQuickData() as any}
        keyboardActive={false}
      />,
    );
    const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
    pasteBtn.getBoundingClientRect = () => new DOMRect(300, 770, 28, 28);
    const elementFromPointSpy = vi.fn(() => pasteBtn);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: elementFromPointSpy,
    });
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    try {
      await act(async () => {
        document.body.appendChild(modal);
        window.dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(pluginMocks.syncOverlay).not.toHaveBeenCalled();
      expect(elementFromPointSpy).not.toHaveBeenCalled();
    } finally {
      modal.remove();
      view.unmount();
    }
  });
});
