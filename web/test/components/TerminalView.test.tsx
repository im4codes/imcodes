/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { fireEvent, render, screen } from '@testing-library/preact';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock('xterm', () => ({
  Terminal: vi.fn().mockImplementation(() => ({
    open: vi.fn(),
    write: vi.fn(),
    reset: vi.fn(),
    loadAddon: vi.fn(),
    dispose: vi.fn(),
    options: {},
    attachCustomKeyEventHandler: vi.fn(),
    hasSelection: vi.fn().mockReturnValue(false),
    getSelection: vi.fn().mockReturnValue(''),
    onData: vi.fn(),
    onResize: vi.fn(),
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

// Mock ResizeObserver which is not available in jsdom
global.ResizeObserver = vi.fn().mockImplementation(() => ({
  observe: vi.fn(),
  unobserve: vi.fn(),
  disconnect: vi.fn(),
}));

import { TerminalView, type TerminalTransport } from '../../src/components/TerminalView.js';
import { createWsTerminalTransport } from '../../src/ws-terminal-transport.js';
import { Terminal as TerminalMock } from 'xterm';
import type { TerminalDiff } from '../../src/types.js';

describe('TerminalView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders a container div with terminal-container class', () => {
    const { container } = render(
      <TerminalView sessionName="test-session" />,
    );
    const div = container.querySelector('.terminal-container');
    expect(div).toBeDefined();
    expect(div).not.toBeNull();
  });

  it('calls onDiff with the applyDiff callback on mount', async () => {
    const onDiff = vi.fn();
    render(
      <TerminalView sessionName="test-session" onDiff={onDiff} />,
    );
    expect(onDiff).toHaveBeenCalledOnce();
    expect(typeof onDiff.mock.calls[0][0]).toBe('function');
  });

  it('applyDiff callback calls term.write with joined lines', async () => {
    const { Terminal } = await import('xterm');
    const mockWrite = vi.fn();
    const mockReset = vi.fn();
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: mockWrite,
      reset: mockReset,
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: {},
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 80,
      rows: 24,
    }));

    let capturedApplyDiff: ((diff: TerminalDiff) => void) | undefined;
    const onDiff = vi.fn((fn) => { capturedApplyDiff = fn; });

    render(
      <TerminalView sessionName="my-session" onDiff={onDiff} />,
    );

    expect(capturedApplyDiff).toBeDefined();

    // Partial update (no fullFrame flag): component uses cursor-addressed write
    const diff: TerminalDiff = {
      rows: 2,
      lines: [[0, 'line one'], [1, 'line two']],
    };
    capturedApplyDiff!(diff);

    // Component writes cursor-positioned escape sequences for partial updates
    expect(mockWrite).toHaveBeenCalledWith(
      '\x1b[1;1Hline one\x1b[K\x1b[2;1Hline two\x1b[K',
      expect.any(Function),
    );
  });

  it('mounts and unmounts without throwing', () => {
    expect(() => {
      const { unmount } = render(
        <TerminalView sessionName="cleanup-session" />,
      );
      unmount();
    }).not.toThrow();
  });

  it('calls Terminal dispose on unmount', async () => {
    const { Terminal } = await import('xterm');
    const mockDispose = vi.fn();
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: vi.fn(),
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: mockDispose,
      options: {},
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 80,
      rows: 24,
    }));

    const { unmount } = render(
      <TerminalView sessionName="dispose-session" />,
    );
    unmount();
    expect(mockDispose).toHaveBeenCalledOnce();
  });

  it('does not subscribe to raw terminal bytes while inactive', async () => {
    const onTerminalRaw = vi.fn();
    render(
      <TerminalView sessionName="inactive-session" ws={{ onTerminalRaw } as any} active={false} />,
    );
    expect(onTerminalRaw).not.toHaveBeenCalled();
  });

  it('does not apply diffs while inactive', async () => {
    const { Terminal } = await import('xterm');
    const mockWrite = vi.fn();
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: mockWrite,
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: {},
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 80,
      rows: 24,
    }));

    let capturedApplyDiff: ((diff: TerminalDiff) => void) | undefined;
    render(
      <TerminalView
        sessionName="inactive-diff"
        active={false}
        onDiff={(fn) => { capturedApplyDiff = fn; }}
      />,
    );

    capturedApplyDiff?.({
      rows: 1,
      lines: [[0, 'hidden update']],
    });

    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('batches raw PTY writes while rendering a preview terminal', async () => {
    vi.useFakeTimers();
    const { Terminal } = await import('xterm');
    const mockWrite = vi.fn((_data: Uint8Array, cb?: () => void) => cb?.());
    const mockScrollToBottom = vi.fn();
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: mockWrite,
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: {},
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: mockScrollToBottom,
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 80,
      rows: 24,
    }));

    let rawHandler: ((data: Uint8Array) => void) | undefined;
    const ws = {
      onTerminalRaw: vi.fn((_session: string, handler: (data: Uint8Array) => void) => {
        rawHandler = handler;
        return vi.fn();
      }),
      onMessage: vi.fn(() => vi.fn()),
    };

    render(
      <TerminalView sessionName="preview-raw" ws={ws as any} preview />,
    );

    expect(rawHandler).toBeDefined();
    rawHandler!(new Uint8Array([65]));
    rawHandler!(new Uint8Array([66]));

    expect(mockWrite).not.toHaveBeenCalled();
    vi.advanceTimersByTime(31);
    expect(mockWrite).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(mockWrite).toHaveBeenCalledOnce();
    expect(Array.from(mockWrite.mock.calls[0][0] as Uint8Array)).toEqual([65, 66]);
    expect(mockScrollToBottom).toHaveBeenCalledOnce();
  });

  it('bounds a slow xterm writer and requests a full snapshot instead of replaying stale bytes', async () => {
    vi.useFakeTimers();
    const { Terminal } = await import('xterm');
    const writes: Array<{ data: Uint8Array | string; done?: () => void }> = [];
    const mockWrite = vi.fn((data: Uint8Array | string, done?: () => void) => {
      writes.push({ data, done });
    });
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(), write: mockWrite, reset: vi.fn(), loadAddon: vi.fn(), dispose: vi.fn(),
      options: {}, attachCustomKeyEventHandler: vi.fn(), hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''), onData: vi.fn(), onResize: vi.fn(), onScroll: vi.fn(),
      focus: vi.fn(), scrollToBottom: vi.fn(), buffer: { active: { baseY: 0, viewportY: 0 } }, cols: 80, rows: 24,
    }));

    let rawHandler: ((data: Uint8Array) => void) | undefined;
    let applyDiff: ((diff: TerminalDiff) => void) | undefined;
    const sendSnapshotRequest = vi.fn();
    const ws = {
      onTerminalRaw: vi.fn((_session: string, handler: (data: Uint8Array) => void) => {
        rawHandler = handler;
        return vi.fn();
      }),
      onMessage: vi.fn(() => vi.fn()),
      sendSnapshotRequest,
    };
    render(<TerminalView sessionName="slow-shell" ws={ws as any} onDiff={(fn) => { applyDiff = fn; }} />);

    rawHandler!(new Uint8Array([65]));
    vi.advanceTimersByTime(16);
    expect(writes).toHaveLength(1);
    // The first write is intentionally held open to model a busy parser.
    rawHandler!(new Uint8Array(64 * 1024 + 1));
    expect(sendSnapshotRequest).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(1);

    // The fresh full frame is allowed through and supersedes the stale queue.
    writes[0]?.done?.();
    applyDiff?.({ rows: 1, lines: [[0, 'fresh']], fullFrame: true });
    expect(writes).toHaveLength(2);
    expect(writes[1]?.data).toContain('\x1b[H');
  });

  it('lets preview full-frame recovery bypass raw suppression and resume later frames', async () => {
    vi.useFakeTimers();
    const { Terminal } = await import('xterm');
    const writes: Array<{ data: Uint8Array | string; done?: () => void }> = [];
    const mockWrite = vi.fn((data: Uint8Array | string, done?: () => void) => {
      writes.push({ data, done });
    });
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(), write: mockWrite, reset: vi.fn(), loadAddon: vi.fn(), dispose: vi.fn(),
      options: {}, attachCustomKeyEventHandler: vi.fn(), hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''), onData: vi.fn(), onResize: vi.fn(), onScroll: vi.fn(),
      focus: vi.fn(), scrollToBottom: vi.fn(), buffer: { active: { baseY: 0, viewportY: 0 } }, cols: 80, rows: 24,
    }));

    let rawHandler: ((data: Uint8Array) => void) | undefined;
    let applyDiff: ((diff: TerminalDiff) => void) | undefined;
    const sendSnapshotRequest = vi.fn();
    const ws = {
      onTerminalRaw: vi.fn((_session: string, handler: (data: Uint8Array) => void) => {
        rawHandler = handler;
        return vi.fn();
      }),
      onMessage: vi.fn(() => vi.fn()),
      sendSnapshotRequest,
    };
    render(<TerminalView sessionName="preview-recovery" ws={ws as any} preview onDiff={(fn) => { applyDiff = fn; }} />);

    rawHandler!(new Uint8Array([65]));
    vi.advanceTimersByTime(32);
    expect(writes).toHaveLength(1);
    // Exceed the smaller preview cap while the first parser write is held.
    rawHandler!(new Uint8Array(16 * 1024 + 1));
    expect(sendSnapshotRequest).toHaveBeenCalledOnce();

    // The full frame must not be suppressed by the recent raw write.
    applyDiff?.({ rows: 1, lines: [[0, 'recovered']], fullFrame: true });
    writes[0]?.done?.();
    expect(writes).toHaveLength(2);
    expect(writes[1]?.data).toContain('\x1b[H');
    writes[1]?.done?.();

    // Recovery clears the suppression window; partial and raw frames resume.
    applyDiff?.({ rows: 1, lines: [[0, 'live partial']] });
    expect(writes).toHaveLength(3);
    writes[2]?.done?.();
    rawHandler!(new Uint8Array([66]));
    vi.advanceTimersByTime(32);
    expect(writes).toHaveLength(4);
  });

  it.each([false, true])('drops a pending raw batch when an authoritative full frame arrives (preview=%s)', async (preview) => {
    vi.useFakeTimers();
    const { Terminal } = await import('xterm');
    const writes: Array<{ data: Uint8Array | string; done?: () => void }> = [];
    const mockWrite = vi.fn((data: Uint8Array | string, done?: () => void) => {
      writes.push({ data, done });
      done?.();
    });
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(), write: mockWrite, reset: vi.fn(), loadAddon: vi.fn(), dispose: vi.fn(),
      options: {}, attachCustomKeyEventHandler: vi.fn(), hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''), onData: vi.fn(), onResize: vi.fn(), onScroll: vi.fn(),
      focus: vi.fn(), scrollToBottom: vi.fn(), buffer: { active: { baseY: 0, viewportY: 0 } }, cols: 80, rows: 24,
    }));

    let rawHandler: ((data: Uint8Array) => void) | undefined;
    let applyDiff: ((diff: TerminalDiff) => void) | undefined;
    const ws = {
      onTerminalRaw: vi.fn((_session: string, handler: (data: Uint8Array) => void) => {
        rawHandler = handler;
        return vi.fn();
      }),
      onMessage: vi.fn(() => vi.fn()),
      sendSnapshotRequest: vi.fn(),
    };
    render(<TerminalView sessionName="pending-full-frame" ws={ws as any} preview={preview} onDiff={(fn) => { applyDiff = fn; }} />);

    // Keep raw bytes in the coalescing timer; they must not resurrect
    // after the authoritative frame replaces the display.
    rawHandler!(new Uint8Array([65]));
    expect(writes).toHaveLength(0);
    applyDiff?.({ rows: 1, lines: [[0, 'authoritative']], fullFrame: true });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.data).toContain('authoritative');

    vi.advanceTimersByTime(32);
    expect(writes).toHaveLength(1);
  });

  it('ignores a diff callback retained by an unmounted view generation', async () => {
    const { Terminal } = await import('xterm');
    const mockWrite = vi.fn();
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(), write: mockWrite, reset: vi.fn(), loadAddon: vi.fn(), dispose: vi.fn(),
      options: {}, attachCustomKeyEventHandler: vi.fn(), hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''), onData: vi.fn(), onResize: vi.fn(), onScroll: vi.fn(),
      focus: vi.fn(), scrollToBottom: vi.fn(), buffer: { active: { baseY: 0, viewportY: 0 } }, cols: 80, rows: 24,
    }));
    let applyDiff: ((diff: TerminalDiff) => void) | undefined;
    const { unmount } = render(<TerminalView sessionName="stale-view" onDiff={(fn) => { applyDiff = fn; }} />);
    unmount();
    applyDiff?.({ rows: 1, lines: [[0, 'late frame']] });
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('sends clipboard text to the session when pasting into the terminal', async () => {
    const { Terminal } = await import('xterm');
    const mockFocus = vi.fn();
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: vi.fn(),
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: {},
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: mockFocus,
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 80,
      rows: 24,
    }));
    const sendInput = vi.fn();

    const { container } = render(
      <TerminalView
        sessionName="paste-session"
        ws={{
          sendInput,
          onTerminalRaw: vi.fn(() => vi.fn()),
          onMessage: vi.fn(() => vi.fn()),
        } as any}
      />,
    );
    const terminal = container.querySelector('.terminal-container') as HTMLElement;
    Object.defineProperty(terminal, 'clientWidth', { value: 640, configurable: true });
    Object.defineProperty(terminal, 'clientHeight', { value: 360, configurable: true });
    const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: vi.fn(() => 'echo pasted\n') },
    });
    terminal.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(mockFocus).toHaveBeenCalled();
    expect(sendInput).toHaveBeenCalledWith('paste-session', 'echo pasted\n');
  });

  it('shows a localized restart action when daemon recovery is exhausted', async () => {
    let onMessage: ((msg: unknown) => void) | undefined;
    const onRestart = vi.fn();
    render(
      <TerminalView
        sessionName="recovery-session"
        onRestart={onRestart}
        ws={{
          onTerminalRaw: vi.fn(() => vi.fn()),
          onMessage: vi.fn((handler: (msg: unknown) => void) => { onMessage = handler; return vi.fn(); }),
        } as any}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    onMessage?.({ type: 'terminal.recovery_exhausted', session: 'recovery-session', reason: 'restart_limit' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId('terminal-recovery-error')).toBeTruthy();
    screen.getByRole('button', { name: 'session.terminal_restart' }).click();
    expect(onRestart).toHaveBeenCalledOnce();
  });
});

describe('TerminalView — diff scroll backlog while frames are stalled', () => {
  /** rAF that only ENQUEUES. Reproduces a sleeping display: no frames are
   *  produced, but WebSocket diffs keep arriving because they are I/O, not
   *  throttled timers. The shared fake-timer config keeps rAF real for the rest
   *  of the suite, so the stall is installed locally and restored after. */
  function installStalledRaf() {
    const queue: FrameRequestCallback[] = [];
    const cancelled = new Set<number>();
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancel = globalThis.cancelAnimationFrame;
    let nextId = 1;
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: FrameRequestCallback) => {
        const id = nextId++;
        queue.push(((t: number) => { if (!cancelled.has(id)) cb(t); }) as FrameRequestCallback);
        return id;
      },
      configurable: true, writable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      value: (id: number) => { cancelled.add(id); },
      configurable: true, writable: true,
    });
    return {
      get queued() { return queue.length; },
      flush() {
        const batch = queue.splice(0, queue.length);
        for (const cb of batch) cb(0);
      },
      restore() {
        Object.defineProperty(globalThis, 'requestAnimationFrame', { value: prevRaf, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: prevCancel, configurable: true, writable: true });
      },
    };
  }

  it('coalesces the scroll frame across a burst of partial diffs', async () => {
    const raf = installStalledRaf();
    try {
      let applyDiff!: (d: unknown) => void;
      render(
        h(TerminalView, {
          sessionName: 'stalled-session',
          onDiff: (fn: (d: unknown) => void) => { applyDiff = fn; },
        } as never),
      );
      await new Promise((r) => setTimeout(r, 60));
      const baseline = raf.queued;

      // 200 PTY updates arriving while the display is asleep. A naive
      // rAF-per-diff queued 200 scroll callbacks, all executed inside the first
      // frame after unlock.
      for (let i = 0; i < 200; i++) {
        applyDiff({
          sessionName: 'stalled-session',
          lines: [[0, `line ${i}`]],
          cols: 80,
          rows: 24,
          fullFrame: false,
        });
      }

      expect(raf.queued - baseline).toBe(1);

      // And the coalesced frame must still actually scroll once frames resume —
      // dropping the work instead of merging it would leave the terminal stuck
      // off-bottom.
      const term = (TerminalMock as unknown as { mock: { results: Array<{ value: { scrollToBottom: ReturnType<typeof vi.fn> } }> } }).mock;
      const instance = term.results[term.results.length - 1]?.value;
      instance?.scrollToBottom?.mockClear?.();
      raf.flush();
      expect(instance?.scrollToBottom).toHaveBeenCalledTimes(1);
    } finally {
      raf.restore();
    }
  });
});

describe('TerminalView — Mac native host scaling modes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubNativeEnv(nativeHost?: Record<string, unknown>) {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' });
    vi.stubGlobal('__IMCODES_NATIVE_HOST__', nativeHost);
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
      maxTouchPoints: 0,
    });
    vi.stubGlobal('innerWidth', 1200);
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === '(hover: hover) and (pointer: fine)',
      media: q,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  }

  it.each([
    ['Catalyst .mac native-1x explicit', { isMacDesktop: true, pageZoomApplied: false, scaleMode: 'native-1x' }],
    ['Catalyst .mac implicit', { isMacDesktop: true, pageZoomApplied: false }],
    ['Designed-for-iPad with WKWebView pageZoom', { isMacDesktop: true, pageZoomApplied: true, scaleMode: 'native-page-zoom' }],
  ])('keeps desktop terminal font metrics (13px / 1.4 / keyboard enabled) for %s', async (_label, nativeHost) => {
    stubNativeEnv(nativeHost);
    const { FitAddon } = await import('@xterm/addon-fit');
    (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
    (FitAddon as unknown as ReturnType<typeof vi.fn>).mockClear();

    const { unmount } = render(<TerminalView sessionName={`term-${_label}`} />);
    expect(TerminalMock).toHaveBeenCalled();
    const ctorOpts = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
    expect(ctorOpts.fontSize).toBe(13);
    expect(ctorOpts.lineHeight).toBe(1.4);
    expect(ctorOpts.disableStdin).toBe(false);
    unmount();
  });

  it('uses uniform 13px / 1.4 terminal font metrics without unbalanced Mac inflation and handles late native-host events cleanly', async () => {
    const { NATIVE_HOST_EVENT } = await import('../../src/native-platform.js');
    const { FitAddon } = await import('@xterm/addon-fit');
    stubNativeEnv(undefined);
    (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
    (FitAddon as unknown as ReturnType<typeof vi.fn>).mockClear();

    const { container, unmount } = render(<TerminalView sessionName="term-legacy-then-late" />);
    const ctorOpts = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
    expect(ctorOpts.fontSize).toBe(13);
    expect(ctorOpts.lineHeight).toBe(1.4);
    expect(ctorOpts.disableStdin).toBe(false);

    const termInstance = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
    const fitInstance = (FitAddon as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
    fitInstance.fit.mockClear();

    // Hidden 0x0 container must NOT call fitAddon.fit()
    vi.stubGlobal('__IMCODES_NATIVE_HOST__', { isMacDesktop: true, pageZoomApplied: false, scaleMode: 'native-1x' });
    window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
    expect(termInstance.options.fontSize).toBe(13);
    expect(termInstance.options.lineHeight).toBe(1.4);
    expect(termInstance.options.disableStdin).toBe(false);
    expect(fitInstance.fit).not.toHaveBeenCalled();

    // Visible positive-dimension container fits cleanly
    const el = container.querySelector('.terminal-container') as HTMLElement;
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 640 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 480 });
    window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
    expect(fitInstance.fit).toHaveBeenCalled();

    fitInstance.fit.mockClear();
    unmount();
    window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
    expect(fitInstance.fit).not.toHaveBeenCalled();
  });
});

describe('TerminalView — Space / window resume fit debouncing', () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 16),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      value: (id: number) => { window.clearTimeout(id); },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: prevRaf, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: prevCancelRaf, configurable: true, writable: true });
    vi.useRealTimers();
  });

  async function mountLaidOutTerminal(initialProposed = { cols: 80, rows: 24 }) {
    let proposed = { ...initialProposed };
    const { FitAddon } = await import('@xterm/addon-fit');
    (FitAddon as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      fit: vi.fn(),
      proposeDimensions: vi.fn(() => proposed),
    }));
    const sendSnapshotRequest = vi.fn();
    const ws = {
      onTerminalRaw: vi.fn(() => vi.fn()),
      onMessage: vi.fn(() => vi.fn()),
      sendSnapshotRequest,
      sendResize: vi.fn(),
    };
    const rendered = render(<TerminalView sessionName="space-resume" ws={ws as any} connected={true} />);
    const container = rendered.container.querySelector('.terminal-container') as HTMLElement;
    Object.defineProperty(container, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 600, configurable: true });

    // Drain initial mount timers (including 400ms fallback fitTimer) and rAF fits so baselines start at zero.
    vi.advanceTimersByTime(500);
    const termInstance = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
    const fitInstance = (FitAddon as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
    fitInstance.fit.mockClear();
    termInstance.scrollToBottom.mockClear();
    sendSnapshotRequest.mockClear();

    return {
      ...rendered,
      termInstance,
      fitInstance,
      sendSnapshotRequest,
      setProposedDimensions(next: { cols: number; rows: number }) {
        proposed = next;
      },
    };
  }

  function setVisibility(state: 'hidden' | 'visible') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  it('skips redundant fit() and scrollToBottom() on short < 3000ms Space switch when dims are unchanged (all event orders)', async () => {
    const view = await mountLaidOutTerminal({ cols: 80, rows: 24 });

    // Order 1: hidden + blur -> visible -> focus (< 3000ms)
    setVisibility('hidden');
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(500);
    setVisibility('visible');
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(50);
    expect(view.fitInstance.fit).not.toHaveBeenCalled();
    expect(view.termInstance.scrollToBottom).not.toHaveBeenCalled();
    expect(view.sendSnapshotRequest).not.toHaveBeenCalled();

    // Order 2: blur + hidden -> focus (while still hidden) -> visible (< 3000ms)
    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    vi.advanceTimersByTime(2_999);
    window.dispatchEvent(new Event('focus'));
    setVisibility('visible');
    vi.advanceTimersByTime(50);
    expect(view.fitInstance.fit).not.toHaveBeenCalled();
    expect(view.termInstance.scrollToBottom).not.toHaveBeenCalled();
    expect(view.sendSnapshotRequest).not.toHaveBeenCalled();

    // Order 3: blur -> focus only (visibilityState remains 'visible', < 3000ms)
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(800);
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(50);
    expect(view.fitInstance.fit).not.toHaveBeenCalled();
    expect(view.termInstance.scrollToBottom).not.toHaveBeenCalled();

    view.unmount();
  });

  it('still fits when container cols/rows actually changed during a short < 3000ms Space switch', async () => {
    const view = await mountLaidOutTerminal({ cols: 80, rows: 24 });

    setVisibility('hidden');
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(400);
    view.setProposedDimensions({ cols: 100, rows: 30 });
    setVisibility('visible');
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(50);

    expect(view.fitInstance.fit).toHaveBeenCalledTimes(1);
    expect(view.termInstance.scrollToBottom).toHaveBeenCalledTimes(1);
    expect(view.sendSnapshotRequest).not.toHaveBeenCalled();

    view.unmount();
  });

  it('forces one coalesced fit + snapshot at >= 3000ms and cleans up all resume listeners on unmount', async () => {
    const view = await mountLaidOutTerminal({ cols: 80, rows: 24 });

    // Threshold 3000ms with duplicate resume events (visible + focus + extra focus)
    setVisibility('hidden');
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(3_000);
    setVisibility('visible');
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(50);

    expect(view.fitInstance.fit).toHaveBeenCalledTimes(1);
    expect(view.termInstance.scrollToBottom).toHaveBeenCalledTimes(1);
    expect(view.sendSnapshotRequest).toHaveBeenCalledTimes(1);

    // Focus arriving right before visibilitychange (>= 3000ms) also coalesces to one fit + one snapshot
    view.fitInstance.fit.mockClear();
    view.termInstance.scrollToBottom.mockClear();
    view.sendSnapshotRequest.mockClear();
    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    vi.advanceTimersByTime(4_000);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(50);

    expect(view.fitInstance.fit).toHaveBeenCalledTimes(1);
    expect(view.termInstance.scrollToBottom).toHaveBeenCalledTimes(1);
    expect(view.sendSnapshotRequest).toHaveBeenCalledTimes(1);

    // Unmount detaches blur, focus, and visibilitychange listeners cleanly.
    view.fitInstance.fit.mockClear();
    view.termInstance.scrollToBottom.mockClear();
    view.sendSnapshotRequest.mockClear();
    view.unmount();

    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    vi.advanceTimersByTime(5_000);
    setVisibility('visible');
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(50);

    expect(view.fitInstance.fit).not.toHaveBeenCalled();
    expect(view.termInstance.scrollToBottom).not.toHaveBeenCalled();
    expect(view.sendSnapshotRequest).not.toHaveBeenCalled();
  });
});

describe('TerminalView desktop autoFocus guard', () => {
  const origWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  const origHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevMatchMedia = globalThis.matchMedia;
  const prevInnerWidth = window.innerWidth;
  const origMaxTouchDesc = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
  let mockClientWidth = 800;
  let mockClientHeight = 600;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockClientWidth = 800;
    mockClientHeight = 600;
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => mockClientWidth });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => mockClientHeight });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 16),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      value: (id: number) => { window.clearTimeout(id); },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280, writable: true });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 });
    Object.defineProperty(globalThis, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (q: string) => ({
        matches: q === '(hover: hover) and (pointer: fine)',
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: prevRaf, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: prevCancelRaf, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'matchMedia', { value: prevMatchMedia, configurable: true, writable: true });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth, writable: true });
    if (origMaxTouchDesc) Object.defineProperty(navigator, 'maxTouchPoints', origMaxTouchDesc);
    if (origWidthDesc) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origWidthDesc);
    if (origHeightDesc) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origHeightDesc);
  });

  it('auto-focuses on desktop mount when active, non-preview, autoFocus default true, and container is visible', () => {
    const { unmount } = render(<TerminalView sessionName="focus-allowed" />);
    const termInstance = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
    vi.advanceTimersByTime(50);
    expect(termInstance.focus).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('does not auto-focus on desktop mount when preview, active={false}, autoFocus={false}, or zero-sized container', () => {
    const cases: Array<{ name: string; props: { preview?: boolean; active?: boolean; autoFocus?: boolean }; zeroSize?: boolean }> = [
      { name: 'preview', props: { preview: true } },
      { name: 'inactive', props: { active: false } },
      { name: 'autofocus-disabled', props: { autoFocus: false } },
      { name: 'hidden-zero-size', props: {}, zeroSize: true },
    ];

    for (const c of cases) {
      mockClientWidth = c.zeroSize ? 0 : 800;
      mockClientHeight = c.zeroSize ? 0 : 600;
      (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
      const { unmount } = render(<TerminalView sessionName={`no-focus-${c.name}`} {...c.props} />);
      const termInstance = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
      vi.advanceTimersByTime(50);
      expect(termInstance.focus).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('restores desktop xterm focus when autoFocus/active flips true or container receives mousedown, without stealing same-window composer or modal focus', () => {
    // 1. Transition autoFocus: false -> true on an already-mounted shell TerminalView (e.g. unfocused SubSessionWindow activated)
    (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
    const sendInput = vi.fn();
    const ws = {
      sendInput,
      sendResize: vi.fn(),
      sendSnapshotRequest: vi.fn(),
      onTerminalRaw: vi.fn(() => vi.fn()),
      onMessage: vi.fn(() => vi.fn()),
    } as any;

    const extComposer = document.createElement('div');
    extComposer.className = 'controls-input';
    extComposer.setAttribute('contenteditable', 'true');
    extComposer.tabIndex = 0;
    document.body.appendChild(extComposer);
    extComposer.focus();
    expect(document.activeElement).toBe(extComposer);

    const { rerender, container, unmount } = render(
      <div class="subsession-window">
        <TerminalView sessionName="reactivate-sub" ws={ws} active={true} autoFocus={false} />
        <div class="controls">
          <div class="controls-input" contenteditable="true" tabIndex={0} data-testid="own-composer" />
        </div>
      </div>,
    );
    const termInstance = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
    vi.advanceTimersByTime(50);
    expect(termInstance.focus).not.toHaveBeenCalled();

    // Activating the SubSessionWindow moves focus away from the external composer into xterm
    rerender(
      <div class="subsession-window">
        <TerminalView sessionName="reactivate-sub" ws={ws} active={true} autoFocus={true} />
        <div class="controls">
          <div class="controls-input" contenteditable="true" tabIndex={0} data-testid="own-composer" />
        </div>
      </div>,
    );
    vi.advanceTimersByTime(50);
    expect(termInstance.focus).toHaveBeenCalledTimes(1);

    // 2. Boundary: when user explicitly focuses own SubSessionWindow composer, active/autoFocus transition does NOT steal focus
    termInstance.focus.mockClear();
    const ownComposer = container.querySelector('[data-testid="own-composer"]') as HTMLElement;
    ownComposer.focus();
    expect(document.activeElement).toBe(ownComposer);
    rerender(
      <div class="subsession-window">
        <TerminalView sessionName="reactivate-sub" ws={ws} active={false} autoFocus={false} />
        <div class="controls">
          <div class="controls-input" contenteditable="true" tabIndex={0} data-testid="own-composer" />
        </div>
      </div>,
    );
    rerender(
      <div class="subsession-window">
        <TerminalView sessionName="reactivate-sub" ws={ws} active={true} autoFocus={true} />
        <div class="controls">
          <div class="controls-input" contenteditable="true" tabIndex={0} data-testid="own-composer" />
        </div>
      </div>,
    );
    vi.advanceTimersByTime(50);
    expect(termInstance.focus).not.toHaveBeenCalled();

    // 3. Boundary: blocking modal dialog prevents stealing focus
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    extComposer.focus();
    rerender(
      <div class="subsession-window">
        <TerminalView sessionName="reactivate-sub" ws={ws} active={false} autoFocus={false} />
      </div>,
    );
    rerender(
      <div class="subsession-window">
        <TerminalView sessionName="reactivate-sub" ws={ws} active={true} autoFocus={true} />
      </div>,
    );
    vi.advanceTimersByTime(50);
    expect(termInstance.focus).not.toHaveBeenCalled();
    modal.remove();

    // 4. Desktop mousedown (including right-click button=2) focuses terminal container cleanly
    const termContainer = container.querySelector('.terminal-container')!;
    termContainer.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 }));
    expect(termInstance.focus).toHaveBeenCalledTimes(1);

    // Read-only blocks mousedown focus
    termInstance.focus.mockClear();
    rerender(
      <div class="subsession-window">
        <TerminalView sessionName="reactivate-sub" ws={ws} active={true} autoFocus={true} readOnly={true} />
      </div>,
    );
    termContainer.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 }));
    expect(termInstance.focus).not.toHaveBeenCalled();

    unmount();
    extComposer.remove();
  });

  it('blocks terminal keystrokes and paste while displaying readOnlyHint when readOnly is true', () => {
    (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
    const sendInput = vi.fn();
    const ws = {
      sendInput,
      sendResize: vi.fn(),
      sendSnapshotRequest: vi.fn(),
      onTerminalRaw: vi.fn(() => vi.fn()),
      onMessage: vi.fn(() => vi.fn()),
    } as any;
    const { container, unmount } = render(
      <TerminalView
        sessionName="deck_sub_sh1"
        ws={ws}
        connected={true}
        readOnly={true}
        readOnlyHint="Shared participants cannot use shell sessions."
      />,
    );
    const termInstance = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
    expect((TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({
      disableStdin: true,
    });
    const onDataCb = termInstance.onData.mock.calls[0]?.[0] as ((d: string) => void) | undefined;
    expect(onDataCb).toBeDefined();
    onDataCb!('rm -rf /\r');
    expect(sendInput).not.toHaveBeenCalled();

    const termContainer = container.querySelector('.terminal-container')!;
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEv, 'clipboardData', { value: { getData: () => 'ls\n' } });
    termContainer.dispatchEvent(pasteEv);
    expect(sendInput).not.toHaveBeenCalled();

    const hint = screen.getByTestId('terminal-readonly-hint');
    expect(hint.textContent).toBe('Shared participants cannot use shell sessions.');
    unmount();
  });

  it('uses bounded scrollback on mobile (400 preview / 1200 normal) vs desktop (2000 / 5000) and releases pending raw chunks on memory warning', () => {
    // Desktop normal + preview
    (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
    const d1 = render(<TerminalView sessionName="sb-desktop-normal" />);
    expect((TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({ scrollback: 5000 });
    d1.unmount();

    (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
    const d2 = render(<TerminalView sessionName="sb-desktop-preview" preview />);
    expect((TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({ scrollback: 2000 });
    d2.unmount();

    // Mobile normal + preview
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390, writable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
      Object.defineProperty(globalThis, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (q: string) => ({ matches: q === '(pointer: coarse)', media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      });

      (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
      const m1 = render(<TerminalView sessionName="sb-mobile-normal" />);
      expect((TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({ scrollback: 1200 });
      m1.unmount();

      (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
      const m2 = render(<TerminalView sessionName="sb-mobile-preview" preview />);
      expect((TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toMatchObject({ scrollback: 400 });
      m2.unmount();

      // Memory warning flushes pending raw chunks while visible, and discards queued bytes when hidden
      let rawHandler: ((data: Uint8Array) => void) | null = null;
      const ws = {
        sendInput: vi.fn(),
        sendResize: vi.fn(),
        sendSnapshotRequest: vi.fn(),
        onTerminalRaw: vi.fn((_session: string, handler: (data: Uint8Array) => void) => {
          rawHandler = handler;
          return vi.fn();
        }),
        onMessage: vi.fn(() => vi.fn()),
      } as any;
      (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
      const m3 = render(<TerminalView sessionName="sb-mem-warn" ws={ws} connected active />);
      const termInstance = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
      termInstance.write.mockClear();

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      rawHandler!(new Uint8Array([65, 66, 67]));
      expect(termInstance.write).not.toHaveBeenCalled();
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      expect(termInstance.write).toHaveBeenCalledTimes(1);

      // While hidden, memory warning discards buffered chunks without writing to xterm, blocks partial writes, and triggers snapshot on rapid (<3s) resume
      let diffHandler: ((diff: TerminalDiff) => void) | null = null;
      let controlHandler: ((msg: any) => void) | null = null;
      const sendSnapshotRequest = vi.fn();
      const wsRapid = {
        sendInput: vi.fn(),
        sendResize: vi.fn(),
        sendSnapshotRequest,
        onTerminalRaw: vi.fn((_session: string, handler: (data: Uint8Array) => void) => {
          rawHandler = handler;
          return vi.fn();
        }),
        onMessage: vi.fn((fn: (msg: any) => void) => {
          controlHandler = fn;
          return vi.fn();
        }),
      } as any;
      (TerminalMock as unknown as ReturnType<typeof vi.fn>).mockClear();
      const m4 = render(
        <TerminalView
          sessionName="sb-mem-rapid-resume"
          ws={wsRapid}
          connected
          active
          onDiff={(fn) => { diffHandler = fn; return vi.fn(); }}
        />,
      );
      const term4 = (TerminalMock as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value;
      term4.write.mockImplementation((_data: unknown, cb?: () => void) => cb?.());
      term4.write.mockClear();
      sendSnapshotRequest.mockClear();

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      rawHandler!(new Uint8Array([68, 69]));
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      expect(term4.write).not.toHaveBeenCalled();

      // Partial raw bytes and partial diffs while waiting for full snapshot MUST be dropped
      rawHandler!(new Uint8Array([70, 71]));
      vi.advanceTimersByTime(100);
      diffHandler!({ sessionName: 'sb-mem-rapid-resume', cols: 80, rows: 24, lines: [[0, 'partial']], fullFrame: false, seq: 1 } as any);
      expect(term4.write).not.toHaveBeenCalled();

      // Rapid resume (<3s = 200ms later) MUST immediately request snapshot without waiting for 3s threshold
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      vi.advanceTimersByTime(200);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(sendSnapshotRequest).toHaveBeenCalledTimes(1);

      // Authoritative full frame restores terminal and re-enables live raw writes
      diffHandler!({ sessionName: 'sb-mem-rapid-resume', cols: 80, rows: 24, lines: [[0, 'restored']], fullFrame: true, seq: 2 } as any);
      expect(term4.write).toHaveBeenCalledTimes(1);
      term4.write.mockClear();
      rawHandler!(new Uint8Array([72, 73]));
      vi.advanceTimersByTime(50);
      expect(term4.write).toHaveBeenCalledTimes(1);

      // Already-pending resync (from stream_reset) must survive hidden memory warning + rapid (<3s) resume
      term4.write.mockClear();
      sendSnapshotRequest.mockClear();
      controlHandler!({ type: 'terminal.stream_reset', session: 'sb-mem-rapid-resume' });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      rawHandler!(new Uint8Array([74, 75]));
      vi.advanceTimersByTime(100);
      expect(term4.write).not.toHaveBeenCalled();

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      vi.advanceTimersByTime(150);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(sendSnapshotRequest).toHaveBeenCalledTimes(1);

      m4.unmount();
      m3.unmount();
    } finally {
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as { visibilityState?: string }).visibilityState;
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('preserves Ctrl/Cmd+C selection copy while rejecting defaultPrevented and active app-reserved shortcuts in attachCustomKeyEventHandler', async () => {
    const { Terminal } = await import('xterm');
    const { setActiveAppShortcutConfig } = await import('../../src/keyboard-shortcuts.js');
    let customKeyHandler: ((ev: KeyboardEvent) => boolean) | undefined;
    let hasSelection = false;
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: vi.fn(),
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: {},
      attachCustomKeyEventHandler: vi.fn((cb: (ev: KeyboardEvent) => boolean) => {
        customKeyHandler = cb;
      }),
      hasSelection: vi.fn(() => hasSelection),
      getSelection: vi.fn(() => 'selected-line'),
      getSelectionPosition: vi.fn(() => ({ start: { y: 0 }, end: { y: 0 } })),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0, getLine: () => ({ isWrapped: false }) } },
      cols: 80,
      rows: 24,
    }));

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    setActiveAppShortcutConfig(null);

    const xtermWrap = document.createElement('div');
    xtermWrap.className = 'xterm';
    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    xtermWrap.appendChild(xtermTa);
    document.body.appendChild(xtermWrap);
    xtermTa.focus();

    const { unmount } = render(<TerminalView sessionName="term-shortcut-guard" />);
    expect(typeof customKeyHandler).toBe('function');

    try {
      // 1. Ctrl+C without selection reaches PTY (`true`); with selection copies & returns `false`
      hasSelection = false;
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true }))).toBe(true);
      hasSelection = true;
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true }))).toBe(false);
      expect(writeText).toHaveBeenCalledWith('selected-line');
      hasSelection = false;

      // 2. Any already-prevented event is blocked from xterm PTY translation
      const prePrevented = new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', ctrlKey: true, cancelable: true });
      prePrevented.preventDefault();
      expect(customKeyHandler!(prePrevented)).toBe(false);

      // 3. Active app-reserved shortcuts return `false` inside xterm even on raw keydown
      for (const init of [
        { key: 'l', code: 'KeyL', altKey: true },
        { key: '1', code: 'Digit1', altKey: true },
        { key: '1', code: 'Digit1', ctrlKey: true },
        { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true },
        { key: '0', code: 'Digit0', ctrlKey: true },
        { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true },
        { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true },
        { key: 'b', code: 'KeyB', ctrlKey: true },
      ]) {
        const ev = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'target', { value: xtermTa });
        expect(customKeyHandler!(ev)).toBe(false);
      }

      // 4. Normal shell keys (Ctrl+Z, Ctrl+L) and cleared slots stay `true` (sent to shell)
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true }))).toBe(true);
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', ctrlKey: true }))).toBe(true);
      // Without desktopPasteShortcut enabled, Ctrl+V stays handled by xterm unless reserved
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true }))).toBe(true);
    } finally {
      setActiveAppShortcutConfig(null);
      unmount();
      xtermWrap.remove();
    }
  });

  it('hands standard platform paste shortcuts to the browser only when desktopPasteShortcut is active and writable', async () => {
    const { Terminal } = await import('xterm');
    let customKeyHandler: ((ev: KeyboardEvent) => boolean) | undefined;
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: vi.fn(),
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: {},
      attachCustomKeyEventHandler: vi.fn((cb: (ev: KeyboardEvent) => boolean) => {
        customKeyHandler = cb;
      }),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 80,
      rows: 24,
    }));

    const origPlatform = navigator.platform;
    const { rerender, unmount } = render(
      <TerminalView sessionName="deck_sub_sh_paste" ws={null} desktopPasteShortcut={true} readOnly={false} />,
    );
    expect(typeof customKeyHandler).toBe('function');

    try {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux x86_64' });
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true }))).toBe(false);
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', ctrlKey: true }))).toBe(true);

      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', metaKey: true }))).toBe(false);
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true }))).toBe(true);

      // Read-only terminals do not bypass custom key handler for paste
      rerender(<TerminalView sessionName="deck_sub_sh_paste" ws={null} desktopPasteShortcut={true} readOnly={true} />);
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux x86_64' });
      expect(customKeyHandler!(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true }))).toBe(true);
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: origPlatform });
      unmount();
    }
  });

  it('prevents empty clipboard paste events from propagating to xterm internal paste handler', async () => {
    const { Terminal } = await import('xterm');
    const sendInput = vi.fn();
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: vi.fn(),
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: {},
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 80,
      rows: 24,
    }));

    const { container, unmount } = render(
      <TerminalView sessionName="deck_sub_sh_empty_paste" ws={{ sendInput, onTerminalRaw: vi.fn(() => vi.fn()) } as never} />,
    );
    const termContainer = container.querySelector('.terminal-container') as HTMLDivElement;
    Object.defineProperty(termContainer, 'clientWidth', { configurable: true, value: 400 });
    Object.defineProperty(termContainer, 'clientHeight', { configurable: true, value: 200 });
    const child = document.createElement('textarea');
    termContainer.appendChild(child);
    const bubbleSpy = vi.fn();
    child.addEventListener('paste', bubbleSpy);

    const emptyPaste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(emptyPaste, 'clipboardData', { value: { getData: () => '' } });
    child.dispatchEvent(emptyPaste);

    expect(emptyPaste.defaultPrevented).toBe(true);
    expect(bubbleSpy).not.toHaveBeenCalled();
    expect(sendInput).not.toHaveBeenCalled();
    unmount();
  });

  it('routes input, resize, raw output, and readOnly state through custom TerminalTransport', async () => {
    const { Terminal } = await import('xterm');
    let onDataCb: ((data: string) => void) | null = null;
    let onResizeCb: ((dims: { cols: number; rows: number }) => void) | null = null;
    const mockWrite = vi.fn();
    const termInstance = {
      open: vi.fn(),
      write: mockWrite,
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: { disableStdin: false },
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn((cb: (data: string) => void) => { onDataCb = cb; }),
      onResize: vi.fn((cb: (dims: { cols: number; rows: number }) => void) => { onResizeCb = cb; }),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 100,
      rows: 30,
    };
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => termInstance);

    let rawHandler: ((data: Uint8Array) => void) | null = null;
    const sendInput = vi.fn();
    const sendResize = vi.fn();
    const onReady = vi.fn();
    const transport: TerminalTransport = {
      sendInput,
      sendResize,
      onRawOutput: (h) => {
        rawHandler = h;
        return () => { rawHandler = null; };
      },
      onReady,
    };

    const { container, rerender, unmount } = render(
      <TerminalView sessionName="machine:srv-1:mt_1" ws={null} connected={true} transport={transport} />,
    );
    const termEl = container.querySelector('.terminal-container') as HTMLElement;
    Object.defineProperty(termEl, 'clientWidth', { value: 640, configurable: true });
    Object.defineProperty(termEl, 'clientHeight', { value: 480, configurable: true });

    onDataCb!('pwd\n');
    expect(sendInput).toHaveBeenCalledWith('pwd\n');

    onResizeCb!({ cols: 120, rows: 40 });
    expect(sendResize).toHaveBeenCalledWith(120, 40);

    rawHandler?.(new TextEncoder().encode('output-chunk'));
    await vi.advanceTimersByTimeAsync(30);
    expect(mockWrite).toHaveBeenCalled();

    rerender(
      <TerminalView sessionName="machine:srv-1:mt_1" ws={null} connected={true} transport={transport} readOnly={true} />,
    );
    expect(termInstance.options.disableStdin).toBe(true);
    sendInput.mockClear();
    onDataCb!('ignored');
    expect(sendInput).not.toHaveBeenCalled();

    unmount();
  });

  it('aborts direct transport via onStreamTruncated instead of dropping output on overflow or hidden memory warning', async () => {
    const { Terminal } = await import('xterm');
    const mockWrite = vi.fn();
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: mockWrite,
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: { disableStdin: false },
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 100,
      rows: 30,
    }));

    let rawHandler: ((data: Uint8Array) => void) | null = null;
    const onStreamTruncated = vi.fn();
    const transport: TerminalTransport = {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      onRawOutput: (h) => {
        rawHandler = h;
        return () => { rawHandler = null; };
      },
      onStreamTruncated,
    };

    const { unmount } = render(
      <TerminalView sessionName="machine:srv-1:mt_ov" ws={null} connected={true} transport={transport} />,
    );

    // Hold first xterm write in-flight (never invoke its done callback), then push >64 KiB backlog
    rawHandler?.(new Uint8Array(1024));
    await vi.advanceTimersByTimeAsync(20);
    expect(mockWrite).toHaveBeenCalledTimes(1);

    rawHandler?.(new Uint8Array(40 * 1024));
    await vi.advanceTimersByTimeAsync(20);
    rawHandler?.(new Uint8Array(40 * 1024));
    await vi.advanceTimersByTimeAsync(20);
    expect(onStreamTruncated).toHaveBeenCalledWith('output_overflow');

    // Subsequent chunks after truncation must never reach term.write
    mockWrite.mockClear();
    rawHandler?.(new Uint8Array(512));
    await vi.advanceTimersByTimeAsync(20);
    expect(mockWrite).not.toHaveBeenCalled();
    unmount();

    // Hidden memory warning with queued pending raw bytes also truncates cleanly
    const onStreamTruncatedMem = vi.fn();
    let rawHandler2: ((data: Uint8Array) => void) | null = null;
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      const m2 = render(
        <TerminalView
          sessionName="machine:srv-1:mt_mem"
          ws={null}
          connected={true}
          transport={{
            sendInput: vi.fn(),
            sendResize: vi.fn(),
            onRawOutput: (h) => {
              rawHandler2 = h;
              return () => { rawHandler2 = null; };
            },
            onStreamTruncated: onStreamTruncatedMem,
          }}
        />,
      );
      rawHandler2?.(new Uint8Array(128));
      window.dispatchEvent(new Event('imcodes:memory-warning'));
      expect(onStreamTruncatedMem).toHaveBeenCalledWith('memory_warning_hidden');
      m2.unmount();
    } finally {
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as { visibilityState?: string }).visibilityState;
    }
  });

  it('resets write in-flight lock across generation switch after overflow and ignores late callbacks from disposed Terminal', async () => {
    const { Terminal } = await import('xterm');
    const createdTerms: Array<{
      write: ReturnType<typeof vi.fn>;
      scrollToBottom: ReturnType<typeof vi.fn>;
      pendingDone: Array<() => void>;
    }> = [];
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => {
      const pendingDone: Array<() => void> = [];
      const termObj = {
        open: vi.fn(),
        write: vi.fn((_data: unknown, done?: () => void) => {
          if (done) pendingDone.push(done);
        }),
        reset: vi.fn(),
        loadAddon: vi.fn(),
        dispose: vi.fn(),
        options: { disableStdin: false },
        attachCustomKeyEventHandler: vi.fn(),
        hasSelection: vi.fn().mockReturnValue(false),
        getSelection: vi.fn().mockReturnValue(''),
        onData: vi.fn(),
        onResize: vi.fn(),
        onScroll: vi.fn(),
        focus: vi.fn(),
        scrollToBottom: vi.fn(),
        buffer: { active: { baseY: 0, viewportY: 0 } },
        cols: 100,
        rows: 30,
        pendingDone,
      };
      createdTerms.push(termObj);
      return termObj;
    });

    let rawHandler1: ((data: Uint8Array) => void) | null = null;
    const onTruncated1 = vi.fn();
    const t1: TerminalTransport = {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      onRawOutput: (h) => {
        rawHandler1 = h;
        return () => { rawHandler1 = null; };
      },
      onStreamTruncated: onTruncated1,
    };

    const { rerender, unmount } = render(
      <TerminalView sessionName="machine:srv-1:gen1" ws={null} connected={true} transport={t1} />,
    );
    const term1 = createdTerms[0]!;

    // Hold gen1 first write callback without invoking it, then overflow >64 KiB
    rawHandler1?.(new Uint8Array(512));
    await vi.advanceTimersByTimeAsync(20);
    expect(term1.write).toHaveBeenCalledTimes(1);
    expect(term1.pendingDone).toHaveLength(1);

    rawHandler1?.(new Uint8Array(40 * 1024));
    await vi.advanceTimersByTimeAsync(20);
    rawHandler1?.(new Uint8Array(40 * 1024));
    await vi.advanceTimersByTimeAsync(20);
    expect(onTruncated1).toHaveBeenCalledWith('output_overflow');

    // Switch same TerminalView instance to gen2 WITHOUT ever completing gen1's write callback
    let rawHandler2: ((data: Uint8Array) => void) | null = null;
    const onTruncated2 = vi.fn();
    const t2: TerminalTransport = {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      onRawOutput: (h) => {
        rawHandler2 = h;
        return () => { rawHandler2 = null; };
      },
      onStreamTruncated: onTruncated2,
    };
    rerender(
      <TerminalView sessionName="machine:srv-1:gen2" ws={null} connected={true} transport={t2} />,
    );
    const term2 = createdTerms[1]!;

    // Gen2 must write cleanly immediately without being blocked by gen1's in-flight write
    rawHandler2?.(new TextEncoder().encode('gen2-first'));
    await vi.advanceTimersByTimeAsync(20);
    expect(term2.write).toHaveBeenCalledTimes(1);

    // Invoke late gen1 write callback while gen2 write is in flight — must be ignored (cannot touch term2 or unlock early)
    term1.pendingDone[0]!();
    expect(term1.scrollToBottom).not.toHaveBeenCalled();

    // Complete gen2's write callback and verify gen2 keeps streaming cleanly
    term2.pendingDone[0]!();
    expect(term2.scrollToBottom).toHaveBeenCalledTimes(1);
    rawHandler2?.(new TextEncoder().encode('gen2-second'));
    await vi.advanceTimersByTimeAsync(20);
    expect(term2.write).toHaveBeenCalledTimes(2);
    expect(onTruncated2).not.toHaveBeenCalled();

    unmount();
  });

  it('createWsTerminalTransport delegates to WsClient and preserves onDiff fallback for older daemons', async () => {
    const { Terminal } = await import('xterm');
    const mockWrite = vi.fn((_data: unknown, cb?: () => void) => cb?.());
    (Terminal as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      open: vi.fn(),
      write: mockWrite,
      reset: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: {},
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 0, viewportY: 0 } },
      cols: 80,
      rows: 24,
    }));

    let registeredRaw: ((data: Uint8Array) => void) | null = null;
    const unsubRaw = vi.fn();
    const fakeWs = {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      onTerminalRaw: vi.fn((_name: string, cb: (data: Uint8Array) => void) => {
        registeredRaw = cb;
        return unsubRaw;
      }),
    };
    const onTruncated = vi.fn();
    const transport = createWsTerminalTransport(fakeWs as never, 'deck_sub_sh1', onTruncated);

    transport.sendInput('ls\n');
    transport.sendResize(110, 32);
    expect(fakeWs.sendInput).toHaveBeenCalledWith('deck_sub_sh1', 'ls\n');
    expect(fakeWs.sendResize).toHaveBeenCalledWith('deck_sub_sh1', 110, 32);

    let applyDiffFn: ((diff: TerminalDiff) => void) | null = null;
    const { unmount } = render(
      <TerminalView
        sessionName="deck_sub_sh1"
        ws={fakeWs as never}
        connected={true}
        transport={transport}
        onDiff={(apply) => {
          applyDiffFn = apply;
          return () => { applyDiffFn = null; };
        }}
      />,
    );

    registeredRaw?.(new TextEncoder().encode('raw-pty-bytes'));
    await vi.advanceTimersByTimeAsync(30);
    expect(mockWrite).toHaveBeenCalled();

    // Version skew: older daemon sending terminal.diff still renders when transport is attached
    mockWrite.mockClear();
    applyDiffFn?.({
      sessionName: 'deck_sub_sh1',
      timestamp: Date.now(),
      fullFrame: true,
      cols: 80,
      rows: 24,
      lines: [[0, 'legacy-tmux-frame']],
    });
    expect(mockWrite).toHaveBeenCalled();

    unmount();
    expect(unsubRaw).toHaveBeenCalled();
  });

  describe('mobile tap delegation (onMobileTap)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function stubMobileEnv() {
      vi.stubGlobal('navigator', {
        platform: 'iPhone',
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
        maxTouchPoints: 5,
      });
      vi.stubGlobal('matchMedia', (q: string) => ({
        matches: q === '(pointer: coarse)',
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
    }

    it('invokes onMobileTap on tap without focusing xterm when mobileInput=false, ignores swipes and readOnly, and preserves mobileInput focus fallback when omitted', () => {
      stubMobileEnv();
      const onMobileTap = vi.fn();
      const { container, rerender, unmount } = render(
        <TerminalView sessionName="mobile-tap" mobileInput={false} onMobileTap={onMobileTap} />,
      );
      const termEl = container.querySelector('.terminal-container') as HTMLElement;
      const termInst = (TerminalMock as unknown as { mock: { results: Array<{ value: { focus: ReturnType<typeof vi.fn> } }> } })
        .mock.results.at(-1)!.value;
      termInst.focus.mockClear();

      // 1. Tap (dx < 10, dy < 10): touchStart prevents native IME focus; touchEnd triggers onMobileTap
      const startPrevented = !fireEvent.touchStart(termEl, {
        touches: [{ clientX: 100, clientY: 120 }],
      });
      expect(startPrevented).toBe(true);
      fireEvent.touchEnd(termEl, {
        changedTouches: [{ clientX: 104, clientY: 123 }],
      });
      expect(onMobileTap).toHaveBeenCalledTimes(1);
      expect(termInst.focus).not.toHaveBeenCalled();

      // 2. Swipe / scroll (dx >= 10 or dy >= 10) must NOT trigger onMobileTap
      onMobileTap.mockClear();
      fireEvent.touchStart(termEl, { touches: [{ clientX: 100, clientY: 120 }] });
      fireEvent.touchEnd(termEl, { changedTouches: [{ clientX: 100, clientY: 145 }] });
      expect(onMobileTap).not.toHaveBeenCalled();

      // 3. readOnly=true must NOT trigger onMobileTap or focus
      rerender(<TerminalView sessionName="mobile-tap" mobileInput={false} readOnly={true} onMobileTap={onMobileTap} />);
      fireEvent.touchStart(termEl, { touches: [{ clientX: 50, clientY: 50 }] });
      fireEvent.touchEnd(termEl, { changedTouches: [{ clientX: 50, clientY: 50 }] });
      expect(onMobileTap).not.toHaveBeenCalled();
      expect(termInst.focus).not.toHaveBeenCalled();

      // 4. Omitting onMobileTap with mobileInput=true preserves SessionPane tap-to-focus fallback
      rerender(<TerminalView sessionName="mobile-tap" mobileInput={true} readOnly={false} />);
      fireEvent.touchStart(termEl, { touches: [{ clientX: 80, clientY: 80 }] });
      fireEvent.touchEnd(termEl, { changedTouches: [{ clientX: 82, clientY: 81 }] });
      expect(termInst.focus).toHaveBeenCalledTimes(1);

      unmount();
    });

    it('does not invoke onMobileTap on desktop', () => {
      vi.stubGlobal('navigator', {
        platform: 'MacIntel',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
        maxTouchPoints: 0,
      });
      const onMobileTap = vi.fn();
      const { container, unmount } = render(
        <TerminalView sessionName="desktop-no-tap" mobileInput={false} onMobileTap={onMobileTap} />,
      );
      const termEl = container.querySelector('.terminal-container') as HTMLElement;
      fireEvent.touchStart(termEl, { touches: [{ clientX: 50, clientY: 50 }] });
      fireEvent.touchEnd(termEl, { changedTouches: [{ clientX: 50, clientY: 50 }] });
      expect(onMobileTap).not.toHaveBeenCalled();
      unmount();
    });
  });
});
