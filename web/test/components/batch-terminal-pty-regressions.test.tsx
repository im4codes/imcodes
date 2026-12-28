/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { TerminalDiff } from '../../src/types.js';
import type { WsClient } from '../../src/ws-client.js';
import { TERMINAL_CONTROL } from '@shared/terminal-protocol.js';

let capturedOnData: ((data: string) => void) | null = null;
let capturedOnResize: ((size: { cols: number; rows: number }) => void) | null = null;
let mockTermWrite = vi.fn();
let mockTermReset = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) =>
      typeof opts === 'string'
        ? opts
        : (opts && typeof opts.defaultValue === 'string' ? opts.defaultValue : key),
  }),
}));

vi.mock('xterm', () => ({
  Terminal: vi.fn().mockImplementation(() => ({
    open: vi.fn(),
    write: (...args: unknown[]) => mockTermWrite(...args),
    reset: (...args: unknown[]) => mockTermReset(...args),
    loadAddon: vi.fn(),
    dispose: vi.fn(),
    options: {},
    attachCustomKeyEventHandler: vi.fn(),
    hasSelection: vi.fn().mockReturnValue(false),
    getSelection: vi.fn().mockReturnValue(''),
    onData: vi.fn((cb: (data: string) => void) => { capturedOnData = cb; }),
    onResize: vi.fn((cb: (size: { cols: number; rows: number }) => void) => { capturedOnResize = cb; }),
    onScroll: vi.fn(),
    focus: vi.fn(),
    scrollToBottom: vi.fn(),
    buffer: { active: { baseY: 0, viewportY: 0 } },
    cols: 80,
    rows: 24,
  })),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn().mockImplementation(() => ({ fit: vi.fn() })),
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: vi.fn().mockImplementation(() => ({})),
}));

global.ResizeObserver = vi.fn().mockImplementation(() => ({
  observe: vi.fn(),
  unobserve: vi.fn(),
  disconnect: vi.fn(),
}));

import { TerminalView } from '../../src/components/TerminalView.js';
import { TerminalTextPreview } from '../../src/components/TerminalTextPreview.js';

function makeTermWs() {
  const msgListeners = new Set<(msg: any) => void>();
  return {
    sendInput: vi.fn(),
    sendResize: vi.fn(),
    sendSnapshotRequest: vi.fn(),
    onTerminalRaw: vi.fn(() => () => {}),
    onTerminalRawReplay: vi.fn(() => () => {}),
    onMessage: vi.fn((fn: (msg: any) => void) => {
      msgListeners.add(fn);
      return () => { msgListeners.delete(fn); };
    }),
    emit(msg: any) {
      for (const fn of msgListeners) fn(msg);
    },
  };
}

describe('Batch 6 — TerminalView & TerminalTextPreview regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedOnData = null;
    capturedOnResize = null;
    mockTermWrite = vi.fn((_data: unknown, cb?: () => void) => { cb?.(); });
    mockTermReset = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('PTY-P1-2: visible unfocused TerminalView (active=true, focused=false) renders diffs while blocking input/paste/resize', () => {
    const ws = makeTermWs();
    let diffHandler: ((d: TerminalDiff) => void) | null = null;
    const { container } = render(
      <TerminalView
        sessionName="deck_sub_w1"
        ws={ws as unknown as WsClient}
        connected={true}
        active={true}
        focused={false}
        onDiff={(apply) => { diffHandler = apply; }}
      />,
    );

    const el = container.querySelector('.terminal-container') as HTMLElement;
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 640 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 480 });

    // Diffs still render live
    act(() => {
      diffHandler?.({ fullFrame: true, rows: 24, cols: 80, lines: [[0, 'live line']] });
    });
    expect(mockTermWrite).toHaveBeenCalled();

    // Input, paste, and resize are all gated while focused=false
    act(() => {
      capturedOnData?.('rm -rf /\n');
      capturedOnResize?.({ cols: 120, rows: 40 });
    });
    fireEvent.paste(el, { clipboardData: { getData: () => 'pasted' } });

    expect(ws.sendInput).not.toHaveBeenCalled();
    expect(ws.sendResize).not.toHaveBeenCalled();
  });

  it('PTY-P1-4: replacing ws while connected stays true re-sends resize and snapshot request', async () => {
    const ws1 = makeTermWs();
    const ws2 = makeTermWs();

    const view = render(
      <TerminalView
        sessionName="deck_sub_w1"
        ws={ws1 as unknown as WsClient}
        connected={true}
        active={true}
      />,
    );

    const el = view.container.querySelector('.terminal-container') as HTMLElement;
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 640 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 480 });

    ws1.sendSnapshotRequest.mockClear();
    view.rerender(
      <TerminalView
        sessionName="deck_sub_w1"
        ws={ws2 as unknown as WsClient}
        connected={true}
        active={true}
      />,
    );

    await waitFor(() => {
      expect(ws2.sendResize).toHaveBeenCalledWith('deck_sub_w1', 80, 24);
      expect(ws2.sendSnapshotRequest).toHaveBeenCalledWith('deck_sub_w1');
    });
  });

  it('PTY-P2-3: STREAM_RESET bumps writeGeneration so stale in-flight write callback cannot block subsequent fullFrame writes', () => {
    const pendingCallbacks: Array<() => void> = [];
    mockTermWrite = vi.fn((_data: unknown, cb?: () => void) => {
      if (cb) pendingCallbacks.push(cb);
    });

    const ws = makeTermWs();
    let diffHandler: ((d: TerminalDiff) => void) | null = null;
    render(
      <TerminalView
        sessionName="deck_sub_w1"
        ws={ws as unknown as WsClient}
        connected={true}
        active={true}
        onDiff={(apply) => { diffHandler = apply; }}
      />,
    );

    act(() => {
      diffHandler?.({ fullFrame: false, rows: 24, cols: 80, lines: [[0, 'old-text']] });
    });
    expect(mockTermWrite).toHaveBeenCalledTimes(1);
    const staleCb = pendingCallbacks.shift()!;

    act(() => {
      ws.emit({ type: TERMINAL_CONTROL.STREAM_RESET, session: 'deck_sub_w1' });
    });
    expect(mockTermReset).toHaveBeenCalledTimes(1);

    // Late callback from pre-reset write must be ignored; new fullFrame write executes immediately
    act(() => {
      staleCb();
      diffHandler?.({ fullFrame: true, rows: 24, cols: 80, lines: [[0, 'fresh-frame']] });
    });
    expect(mockTermWrite).toHaveBeenCalledTimes(2);
    expect(String(mockTermWrite.mock.calls[1]![0])).toContain('fresh-frame');
  });

  it('PTY-P2-1: TerminalTextPreview disposes onHistory registration on unmount', () => {
    const unregisterHistory = vi.fn();
    const unregisterDiff = vi.fn();
    const { unmount } = render(
      <TerminalTextPreview
        sessionName="deck_sub_shell"
        ws={null}
        connected={false}
        onDiff={() => unregisterDiff}
        onHistory={() => unregisterHistory}
      />,
    );

    unmount();
    expect(unregisterHistory).toHaveBeenCalledTimes(1);
    expect(unregisterDiff).toHaveBeenCalledTimes(1);
  });

  it('REWORK P0-5: gates sendResize while unfocused, blocks mismatched WS, and syncs resize on focus restore with non-zero dims', async () => {
    const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 640 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 });
    try {
      const wsA = {
        ...makeTermWs(),
        targetsServer: vi.fn((sid: string) => sid === 'srv-a'),
        getExternalRelayOrigin: vi.fn(() => null),
      };
      const wsWrong = {
        ...makeTermWs(),
        targetsServer: vi.fn((sid: string) => sid === 'srv-wrong'),
        getExternalRelayOrigin: vi.fn(() => null),
      };

      const view = render(
        <TerminalView
          sessionName="deck_sub_w1"
          ws={wsA as unknown as WsClient}
          connected={true}
          serverId="srv-a"
          active={true}
          focused={false}
        />,
      );

      // Visible unfocused mount must NOT send resize
      expect(wsA.sendResize).not.toHaveBeenCalled();

      // Swapping to mismatched WS must NOT send snapshot or resize
      view.rerender(
        <TerminalView
          sessionName="deck_sub_w1"
          ws={wsWrong as unknown as WsClient}
          connected={true}
          serverId="srv-a"
          active={true}
          focused={false}
        />,
      );
      expect(wsWrong.sendSnapshotRequest).not.toHaveBeenCalled();
      expect(wsWrong.sendResize).not.toHaveBeenCalled();

      // Restoring matching WS + gaining focus syncs dimensions
      wsA.sendResize.mockClear();
      view.rerender(
        <TerminalView
          sessionName="deck_sub_w1"
          ws={wsA as unknown as WsClient}
          connected={true}
          serverId="srv-a"
          active={true}
          focused={true}
        />,
      );
      await waitFor(() => {
        expect(wsA.sendResize).toHaveBeenCalledWith('deck_sub_w1', 80, 24);
      });
    } finally {
      if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW);
      if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH);
    }
  });
});
