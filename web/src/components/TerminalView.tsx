import { useEffect, useRef, useCallback, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { useCoalescedFrame } from '../hooks/useCoalescedFrame.js';
import { Terminal } from 'xterm';
import { FitAddon } from '@xterm/addon-fit';
import 'xterm/css/xterm.css';
import type { WsClient } from '../ws-client.js';
import type { TerminalDiff } from '../types.js';
import type { TerminalDiffRegistration } from '../terminal-diff-registry.js';
import { IOS_MAC_TERMINAL_FONT_SIZE, shouldUseIosMacTextScale } from '../native-platform.js';
import { isMobileDevice, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { useGlobalFontDelta } from '../global-font.js';
import { useUiScale } from '../ui-scale.js';
import { resolveTerminalTheme, useAppTheme } from '../theme.js';
import { TERMINAL_CONTROL } from '@shared/terminal-protocol.js';
import { applyDiffToRows, fullFrameWriteFromDiff, isRenderableLineIndex, resolveDiffRows } from '../terminal-frame.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import { hasDomBlockingOverlay, matchesDesktopTerminalPasteShortcut, matchesReservedAppShortcutForTerminal } from '../keyboard-shortcuts.js';

export interface TerminalTransport {
  sendInput: (data: string) => void;
  sendResize: (cols: number, rows: number) => void;
  onRawOutput: (handler: (data: Uint8Array) => void) => () => void;
  onRawReplay?: (handler: (data: Uint8Array) => void) => () => void;
  requestSnapshot?: () => void;
  onReady?: (dims: { cols: number; rows: number }) => void;
  /** Invoked when a direct stream without snapshot recovery had to drop queued bytes. */
  onStreamTruncated?: (reason: string) => void;
}

interface Props {
  sessionName: string;
  ws: WsClient | null;
  connected?: boolean;
  /** Optional server scope used for defense-in-depth WS target checks. */
  serverId?: string;
  /** Optional external relay origin used for defense-in-depth WS target checks. */
  externalRelayOrigin?: string | null;
  /** Optional custom transport (used for controlled-node machine PTYs instead of tmux session). */
  transport?: TerminalTransport;
  /** When false, keep the terminal mounted but pause expensive live work. */
  active?: boolean;
  /** When false, keep live diff/raw rendering active while gating input, paste, resize, and auto-focus. Defaults to `active`. */
  focused?: boolean;
  /** When false, do not auto-focus the terminal on desktop mount (for previews/pinned/background views). */
  autoFocus?: boolean;
  /** Optimize for embedded preview cards: coalesce raw writes and reduce idle work. */
  preview?: boolean;
  /** Registers this view's frame handler; the returned function unregisters it. */
  onDiff?: TerminalDiffRegistration;
  onHistory?: (applyHistory: (content: string) => void) => void | (() => void);
  /** Receives a function that focuses the xterm terminal — call it to restore keyboard to xterm. */
  onFocusFn?: (fn: () => void) => void | (() => void);
  /** Receives a function that fits the terminal to its container and syncs size to tmux. */
  onFitFn?: (fn: () => void) => void | (() => void);
  /** Receives a function that forces the terminal to scroll to the bottom. */
  onScrollBottomFn?: (fn: () => void) => void | (() => void);
  /** When true, allow keyboard input on mobile (for shell/ssh sessions). */
  mobileInput?: boolean;
  /** Optional callback invoked on a non-scroll tap inside the terminal on mobile when interactive. */
  onMobileTap?: () => void;
  /** When true, let platform paste shortcuts (`Ctrl+V` / `Cmd+V`) fall through to browser paste instead of xterm control bytes. */
  desktopPasteShortcut?: boolean;
  /** When true, block terminal input/paste (used for viewer shares and participant-forbidden shell/script views). */
  readOnly?: boolean;
  /** Optional read-only notice banner shown over the top of the terminal. */
  readOnlyHint?: string;
  /** Action shown when daemon recovery is exhausted instead of leaving a black pane. */
  onRestart?: () => void;
}

const PREVIEW_RAW_FLUSH_MS = 32;
const PREVIEW_RAW_MAX_BYTES = 16 * 1024;
const RAW_FLUSH_MS = 16;
const RAW_MAX_BYTES = 64 * 1024;
const PREVIEW_DIFF_SUPPRESS_AFTER_RAW_MS = 1000;
/**
 * While a resync is pending the view discards every byte (a partial ANSI stream
 * cannot be truncated), so it is only as live as the snapshot it is waiting for.
 * That snapshot can be lost: the request raced a closing socket, the daemon was
 * mid-capture, the server dropped the frame for a slow socket. The first retry
 * comes quickly; later ones back off so a daemon that is genuinely gone is not
 * hammered. There is no give-up: a view stuck on an old picture is the failure.
 */
const RESYNC_RETRY_FIRST_MS = 1_500;
const RESYNC_RETRY_MAX_MS = 10_000;
/** Returning to a tab that was hidden at least this long verifies the screen against the pane. */
const VISIBILITY_RESYNC_MIN_HIDDEN_MS = 3_000;

export { resolveDiffRows, isRenderableLineIndex };

function requestFrame(callback: FrameRequestCallback): number | ReturnType<typeof setTimeout> {
  const raf = globalThis.requestAnimationFrame;
  if (typeof raf === 'function') return raf.call(globalThis, callback);
  return setTimeout(() => callback(Date.now()), 0);
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/** Join only soft-wrapped xterm rows; preserve explicit newlines. */
export function joinWrappedTerminalSelection(selection: string, continuationRows: readonly boolean[]): string {
  const lines = selection.split('\n');
  if (lines.length <= 1) return selection;
  let joined = lines[0] ?? '';
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    // xterm pads a soft-wrapped row to the terminal width. Those padding
    // spaces are visual only and must not enter copied URLs or other tokens.
    if (continuationRows[i - 1]) {
      joined = joined.replace(/\s+$/u, '');
      joined += line;
    } else {
      joined += `\n${line}`;
    }
  }
  return joined;
}

export function TerminalView({ sessionName, ws, connected, serverId, externalRelayOrigin: externalRelayOriginProp, transport, active = true, focused: focusedProp, autoFocus = true, preview = false, onDiff, onHistory, onFocusFn, onFitFn, onScrollBottomFn, mobileInput, onMobileTap, desktopPasteShortcut = false, readOnly = false, readOnlyHint, onRestart }: Props) {
  const normalizedPropRelayOrigin = externalRelayOriginProp !== undefined
    ? (externalRelayOriginProp ? normalizeRelayOrigin(externalRelayOriginProp) : null)
    : undefined;
  const matchedWs = ws && (!serverId && normalizedPropRelayOrigin === undefined
    ? true
    : doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin))
    ? ws
    : null;
  const { t } = useTranslation();
  const { resolved: resolvedTheme } = useAppTheme();
  const resolvedThemeRef = useRef(resolvedTheme);
  resolvedThemeRef.current = resolvedTheme;
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const linesRef = useRef<string[]>([]);
  const wsRef = useRef(matchedWs);
  wsRef.current = matchedWs;
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const activeRef = useRef(active);
  activeRef.current = active;
  const focused = focusedProp ?? active;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const autoFocusRef = useRef(autoFocus);
  autoFocusRef.current = autoFocus;
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const mobileInputRef = useRef(mobileInput);
  mobileInputRef.current = mobileInput;
  const onMobileTapRef = useRef(onMobileTap);
  onMobileTapRef.current = onMobileTap;
  const desktopPasteShortcutRef = useRef(desktopPasteShortcut);
  desktopPasteShortcutRef.current = desktopPasteShortcut;
  const focusTerminalIfEligible = useCallback(() => {
    const el = containerRef.current;
    if (
      isMobileRef.current
      || previewRef.current
      || !activeRef.current
      || !focusedRef.current
      || autoFocusRef.current === false
      || readOnlyRef.current
      || !el
      || !el.isConnected
      || el.clientWidth <= 0
      || el.clientHeight <= 0
    ) {
      return;
    }
    const doc = el.ownerDocument;
    if (hasDomBlockingOverlay(doc)) return;
    const activeEl = doc.activeElement as HTMLElement | null;
    if (activeEl && !el.contains(activeEl)) {
      if (activeEl.closest?.('.floating-panel')) return;
      const scope = el.closest?.('.subsession-window') ?? el.closest?.('.session-pane');
      const activeInOwnComposer = Boolean(
        scope?.contains(activeEl)
        && activeEl.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], .cm-editor, .fb-editor-cm, .controls-input'),
      );
      if (activeInOwnComposer) return;
    }
    termRef.current?.focus();
  }, []);
  const pendingRawChunksRef = useRef<Uint8Array[]>([]);
  const pendingRawBytesRef = useRef(0);
  // xterm's parser is asynchronous. Serialise *all* writes (raw PTY bytes and
  // diff frames) so a timer flush cannot enter term.write while the previous
  // frame is still being parsed. A bounded queue is essential here: when the
  // parser/render loop is slower than a busy PTY, an unbounded queue displays
  // old bytes seconds after the live screen has changed. We recover by asking
  // the daemon for a fresh full-frame snapshot instead of dropping an
  // arbitrary middle of an ANSI stream.
  type TerminalWrite = { data: Uint8Array | string; bytes: number; fullFrame?: boolean; raw?: boolean; reset?: boolean };
  const terminalWriteQueueRef = useRef<TerminalWrite[]>([]);
  const terminalWriteQueuedBytesRef = useRef(0);
  const terminalWriteInFlightRef = useRef(false);
  const writeGenerationRef = useRef(0);
  const rawResyncPendingRef = useRef(false);
  const streamTruncatedRef = useRef(false);
  const needsSnapshotOnResumeRef = useRef(false);
  const resyncWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resyncAttemptRef = useRef(0);
  const rawFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRawWriteAtRef = useRef(0);
  const rawSubscriptionGenerationRef = useRef(0);
  const diffSubscriptionGenerationRef = useRef(0);
  const controlSubscriptionGenerationRef = useRef(0);

  // Touch scroll tracking: suppress auto-scroll for 1s after user releases touch
  const lastTouchEndRef = useRef<number>(0);
  const isTouchingRef = useRef(false);
  const touchStartPosRef = useRef<{ x: number; y: number } | null>(null);
  // User intent: true = auto-follow bottom (State 2), false = user scrolled up (State 1).
  // Only changed by real user scroll actions (onScroll), NOT by onLineFeed/writes.
  // This prevents intermediate xterm write states from corrupting the follow flag.
  const autoFollowRef = useRef(true);
  // NOTE: two write-only refs used to live here. Nothing ever READ them, so
  // they suppressed nothing while their comments claimed otherwise — which
  // repeatedly misled freeze investigations. They are removed rather than
  // "restored": rebuilding a scroll-intent guard from a stale comment risks
  // swallowing real user scrolls, and that belongs in its own change with its
  // own acceptance criteria.

  const [isMobile, setIsMobile] = useState(() => isMobileDevice());
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;

  // Coalesced scroll-to-bottom for the diff data path. Repeat requests replace
  // the pending frame instead of appending a new one, and the frame is
  // cancelled on unmount. See useCoalescedFrame for the lock-screen rationale.
  const scheduleFrame = useCoalescedFrame();
  const scheduleScrollToBottom = useCallback(() => {
    scheduleFrame(() => {
      const term = termRef.current;
      if (!term) return;
      term.scrollToBottom();
    });
  }, [scheduleFrame]);

  // Scroll state: show button + progress bar when scrolled up
  const [scrolledUp, setScrolledUp] = useState(false);
  const [scrollProgress, setScrollProgress] = useState(1); // 0..1, 1 = bottom
  const scrollHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showScrollbar, setShowScrollbar] = useState(false);
  const [recoveryError, setRecoveryError] = useState(false);
  const [useIosMacTextScale, setUseIosMacTextScale] = useState(() => shouldUseIosMacTextScale());
  const [globalFontDelta] = useGlobalFontDelta();
  const [uiScale] = useUiScale();
  const globalFontDeltaRef = useRef(globalFontDelta);
  globalFontDeltaRef.current = globalFontDelta;

  const fitIfVisible = useCallback((): boolean => {
    if (!activeRef.current) return false;
    const fit = fitRef.current;
    const el = containerRef.current;
    if (!fit || !el || el.clientWidth <= 0 || el.clientHeight <= 0) return false;
    fit.fit();
    return true;
  }, []);

  useEffect(() => {
    let rafId = 0;
    const syncPlatform = () => {
      const nextMobile = isMobileDevice();
      const nextScale = shouldUseIosMacTextScale();
      setIsMobile((prev) => (prev === nextMobile ? prev : nextMobile));
      setUseIosMacTextScale((prev) => (prev === nextScale ? prev : nextScale));
      const term = termRef.current;
      if (term) {
        const baseFontSize = nextScale ? IOS_MAC_TERMINAL_FONT_SIZE : 13;
        term.options.fontSize = Math.max(8, baseFontSize + globalFontDeltaRef.current);
        term.options.lineHeight = nextScale ? 1.45 : 1.4;
        term.options.scrollback = nextMobile ? (previewRef.current ? 400 : 1200) : (previewRef.current ? 2000 : 5000);
        term.options.disableStdin = Boolean(readOnlyRef.current) || (nextMobile && !mobileInput);
        fitIfVisible();
        cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => { fitIfVisible(); });
      }
    };
    syncPlatform();
    const unsubscribe = subscribeDeviceLayoutChange(syncPlatform, { includeResize: false });
    return () => {
      cancelAnimationFrame(rafId);
      unsubscribe();
    };
  }, [fitIfVisible, mobileInput, readOnly, globalFontDelta, uiScale]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = resolveTerminalTheme(resolvedTheme);
  }, [resolvedTheme]);

  const clearRawFlushTimer = useCallback(() => {
    if (rawFlushTimerRef.current) {
      clearTimeout(rawFlushTimerRef.current);
      rawFlushTimerRef.current = null;
    }
  }, []);

  const clearResyncWatchdog = useCallback(() => {
    if (resyncWatchdogRef.current) {
      clearTimeout(resyncWatchdogRef.current);
      resyncWatchdogRef.current = null;
    }
    resyncAttemptRef.current = 0;
  }, []);

  /**
   * Stop trusting the incoming stream until a full frame arrives, and keep
   * asking for one until it does. `requestNow` is false when the request was
   * already sent by the caller (or by the reset handler in the socket client).
   */
  const beginResync = useCallback((requestNow: boolean) => {
    const t = transportRef.current;
    if (t && !t.requestSnapshot) {
      // Custom transports without snapshot recovery stay streaming instead of wedging in resync state.
      return;
    }
    rawResyncPendingRef.current = true;
    if (requestNow) {
      try {
        if (t) t.requestSnapshot?.();
        else wsRef.current?.sendSnapshotRequest(sessionName);
      } catch { /* the watchdog asks again */ }
    }
    if (resyncWatchdogRef.current) return;
    const arm = (): void => {
      const delay = Math.min(RESYNC_RETRY_FIRST_MS * 2 ** resyncAttemptRef.current, RESYNC_RETRY_MAX_MS);
      resyncWatchdogRef.current = setTimeout(() => {
        resyncWatchdogRef.current = null;
        if (!rawResyncPendingRef.current || !activeRef.current) return;
        resyncAttemptRef.current += 1;
        try {
          const curT = transportRef.current;
          if (curT) curT.requestSnapshot?.();
          else wsRef.current?.sendSnapshotRequest(sessionName);
        } catch { /* try again next round */ }
        arm();
      }, delay);
    };
    arm();
  }, [sessionName]);

  const discardPendingRaw = useCallback(() => {
    clearRawFlushTimer();
    pendingRawChunksRef.current = [];
    pendingRawBytesRef.current = 0;
    terminalWriteQueueRef.current = [];
    terminalWriteQueuedBytesRef.current = 0;
    rawResyncPendingRef.current = false;
    needsSnapshotOnResumeRef.current = false;
    clearResyncWatchdog();
  }, [clearRawFlushTimer, clearResyncWatchdog]);

  const drainTerminalWriteQueue = useCallback(() => {
    if (terminalWriteInFlightRef.current) return;
    const term = termRef.current;
    const item = terminalWriteQueueRef.current.shift();
    if (!term || !item) return;
    terminalWriteQueuedBytesRef.current = Math.max(0, terminalWriteQueuedBytesRef.current - item.bytes);
    terminalWriteInFlightRef.current = true;
    if (item.raw) lastRawWriteAtRef.current = Date.now();
    if (item.reset) {
      term.reset();
      linesRef.current = [];
    }
    const writeGen = writeGenerationRef.current;
    const payload = typeof item.data !== 'string' && item.data.byteLength === 0 ? '' : item.data;
    term.write(payload, () => {
      if (writeGen !== writeGenerationRef.current || termRef.current !== term) return;
      // Snap to bottom after each PTY write. CC redraws its UI from cursor-home
      // (\x1b[H) which makes xterm follow the cursor to the top; snapping here
      // ensures the viewport stays at the bottom showing the latest output.
      term.scrollToBottom();
      terminalWriteInFlightRef.current = false;
      drainTerminalWriteQueue();
    });
  }, []);

  const writeTerminal = useCallback((data: Uint8Array | string, fullFrame = false, raw = false, reset = false) => {
    if (!activeRef.current || !termRef.current) return;
    if (!fullFrame && (rawResyncPendingRef.current || streamTruncatedRef.current)) return;
    const bytes = typeof data === 'string' ? data.length : data.byteLength;
    const maxBytes = previewRef.current ? PREVIEW_RAW_MAX_BYTES : RAW_MAX_BYTES;
    // Backlog = what is queued behind the parser plus the write it is chewing
    // on. An idle writer has no backlog, so one large chunk (a big `cat`, a
    // screen redraw) is accepted instead of being mistaken for congestion and
    // answered by throwing the bytes away and resyncing.
    const hasBacklog = terminalWriteQueuedBytesRef.current > 0 || terminalWriteInFlightRef.current;
    if (!fullFrame && hasBacklog && terminalWriteQueuedBytesRef.current + bytes > maxBytes) {
      if (transportRef.current && !transportRef.current.requestSnapshot) {
        // Direct PTY streams have no snapshot recovery: mark stream truncated,
        // stop accepting further output for this generation, and notify caller to close/reconnect.
        clearRawFlushTimer();
        pendingRawChunksRef.current = [];
        pendingRawBytesRef.current = 0;
        terminalWriteQueueRef.current = [];
        terminalWriteQueuedBytesRef.current = 0;
        streamTruncatedRef.current = true;
        transportRef.current.onStreamTruncated?.('output_overflow');
        return;
      }
      // A partial ANSI stream cannot be safely truncated. Drop only the
      // queued (not in-flight) bytes and resynchronise from a full snapshot.
      terminalWriteQueueRef.current = [];
      terminalWriteQueuedBytesRef.current = 0;
      if (!rawResyncPendingRef.current) beginResync(true);
      return;
    }
    if (fullFrame) {
      // A full frame supersedes every queued partial/raw frame. It is the
      // authoritative recovery point after an overflow or stream reset.
      clearRawFlushTimer();
      pendingRawChunksRef.current = [];
      pendingRawBytesRef.current = 0;
      terminalWriteQueueRef.current = [];
      terminalWriteQueuedBytesRef.current = 0;
      rawResyncPendingRef.current = false;
      needsSnapshotOnResumeRef.current = false;
      clearResyncWatchdog();
      // The authoritative frame replaces the bytes that triggered recovery;
      // preview diff suppression must not hide the first live partial frame
      // after this point.
      lastRawWriteAtRef.current = 0;
    }
    terminalWriteQueueRef.current.push({ data, bytes, fullFrame, raw, reset });
    terminalWriteQueuedBytesRef.current += bytes;
    drainTerminalWriteQueue();
  }, [beginResync, clearRawFlushTimer, clearResyncWatchdog, drainTerminalWriteQueue]);

  const flushPendingRaw = useCallback(() => {
    clearRawFlushTimer();
    const chunks = pendingRawChunksRef.current;
    const totalBytes = pendingRawBytesRef.current;
    if (chunks.length === 0 || totalBytes === 0) return;
    pendingRawChunksRef.current = [];
    pendingRawBytesRef.current = 0;
    writeTerminal(concatChunks(chunks, totalBytes), false, true);
  }, [clearRawFlushTimer, writeTerminal]);

  const enqueueRawWrite = useCallback((data: Uint8Array) => {
    if (!activeRef.current || rawResyncPendingRef.current || streamTruncatedRef.current) return;
    pendingRawChunksRef.current.push(data);
    pendingRawBytesRef.current += data.byteLength;
    const maxBytes = previewRef.current ? PREVIEW_RAW_MAX_BYTES : RAW_MAX_BYTES;
    if (pendingRawBytesRef.current >= maxBytes) {
      flushPendingRaw();
      return;
    }
    if (!rawFlushTimerRef.current) {
      rawFlushTimerRef.current = setTimeout(flushPendingRaw, previewRef.current ? PREVIEW_RAW_FLUSH_MS : RAW_FLUSH_MS);
    }
  }, [flushPendingRaw]);

  useEffect(() => {
    writeGenerationRef.current += 1;
    terminalWriteInFlightRef.current = false;
    streamTruncatedRef.current = false;
    const term = new Terminal({
      theme: resolveTerminalTheme(resolvedThemeRef.current),
      fontFamily: "'Cascadia Code', 'Fira Code', 'SF Mono', monospace",
      fontSize: Math.max(8, (useIosMacTextScale ? IOS_MAC_TERMINAL_FONT_SIZE : 13) + globalFontDeltaRef.current),
      lineHeight: useIosMacTextScale ? 1.45 : 1.4,
      convertEol: true,
      scrollback: isMobileRef.current ? (preview ? 400 : 1200) : (preview ? 2000 : 5000),
      allowTransparency: false,
      cursorBlink: !preview,
      // On mobile: disable xterm stdin unless mobileInput is set (shell sessions
      // need keyboard for interactive SSH-like input). Never accept stdin in readOnly mode.
      disableStdin: Boolean(readOnlyRef.current) || (isMobileRef.current && !mobileInput),
    });

    // The isolated real-browser shell harness uses the xterm API to select and
    // checksum wrapped output deterministically. This hook is opt-in and only
    // exposed when the harness sets the test flag before app startup.
    const testWindow = globalThis as typeof globalThis & {
      __IMC_SHELL_BROWSER_TEST__?: boolean;
      __imcShellTerminal?: Terminal;
      __imcShellTerminals?: Record<string, Terminal>;
      __imcShellLastCopied?: string;
    };
    if (testWindow.__IMC_SHELL_BROWSER_TEST__) {
      testWindow.__imcShellTerminals ??= {};
      testWindow.__imcShellTerminals[sessionName] = term;
      if (!testWindow.__imcShellTerminal) testWindow.__imcShellTerminal = term;
    }

    // Copy selected text to clipboard on Ctrl+C / Cmd+C when selection exists
    term.attachCustomKeyEventHandler((ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'c' && term.hasSelection()) {
        const position = term.getSelectionPosition();
        const continuationRows: boolean[] = [];
        if (position) {
          for (let row = position.start.y + 1; row <= position.end.y; row++) {
            continuationRows.push(term.buffer.active.getLine(row)?.isWrapped ?? false);
          }
        }
        const copiedText = joinWrappedTerminalSelection(term.getSelection(), continuationRows);
        if (testWindow.__IMC_SHELL_BROWSER_TEST__) testWindow.__imcShellLastCopied = copiedText;
        void navigator.clipboard.writeText(copiedText);
        return false; // prevent sending ^C to tmux when we're copying
      }
      if (
        desktopPasteShortcutRef.current
        && !previewRef.current
        && !readOnlyRef.current
        && matchesDesktopTerminalPasteShortcut(ev)
      ) {
        return false;
      }
      // App shortcuts already handled in capture phase or reserved by active app bindings
      // must never be swallowed/translated into PTY keystrokes by xterm.
      if (ev.defaultPrevented) {
        return false;
      }
      if (ev.type === 'keydown' && matchesReservedAppShortcutForTerminal(ev)) {
        return false;
      }
      return true;
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    let fitTimer: ReturnType<typeof setTimeout> | null = null;

    if (containerRef.current) {
      term.open(containerRef.current);
      // Defer fit until container has non-zero dimensions (mobile needs a frame to lay out)
      let fitDone = false;
      let readyNotified = false;
      const notifyReadyOnce = () => {
        if (readyNotified) return;
        readyNotified = true;
        transportRef.current?.onReady?.({ cols: term.cols, rows: term.rows });
      };
      const doFit = () => {
        if (!activeRef.current) return;
        const el = containerRef.current;
        if (el && el.clientWidth > 0 && el.clientHeight > 0) {
          fitAddon.fit();
          fitDone = true;
          notifyReadyOnce();
        }
      };
      requestFrame(() => {
        doFit();
        if (!fitDone) requestFrame(() => { doFit(); });
      });
      // Fallback: fit only if container is visible with positive dimensions,
      // while still firing onReady so hidden transports do not stall.
      fitTimer = setTimeout(() => {
        if (!activeRef.current) return;
        if (!fitDone) {
          if (fitIfVisible()) {
            fitDone = true;
          }
          notifyReadyOnce();
        }
      }, 400);
      // Auto-focus handled by the active/autoFocus effect below so both initial mount
      // and window reactivation/re-focus restore keyboard input reliably.
    }

    // Forward all keyboard input to the tmux session — but skip when terminal
    // is hidden (display:none on ancestor sets clientWidth/Height to 0).
    // This prevents keys from going to the terminal in chat mode even if
    // xterm's hidden textarea still has focus.
    term.onData((data) => {
      if (!data || readOnlyRef.current || !activeRef.current || !focusedRef.current) return;
      const el = containerRef.current;
      if (el && el.clientWidth === 0 && el.clientHeight === 0) return;
      if (transportRef.current) {
        transportRef.current.sendInput(data);
      } else {
        wsRef.current?.sendInput(sessionName, data);
      }
    });

    const handlePaste = (ev: ClipboardEvent) => {
      const el = containerRef.current;
      if (!el || (el.clientWidth === 0 && el.clientHeight === 0)) return;
      if (!activeRef.current || !focusedRef.current) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (readOnlyRef.current) return;
      const text = ev.clipboardData?.getData('text/plain') ?? '';
      if (!text) return;
      term.focus();
      if (transportRef.current) {
        transportRef.current.sendInput(text);
      } else {
        wsRef.current?.sendInput(sessionName, text);
      }
    };
    containerRef.current?.addEventListener('paste', handlePaste, { capture: true });

    // Sync terminal dimensions to tmux on every resize — but only when visible.
    // When hidden (chat mode), the parent sends a large fallback size (200x50)
    // to keep tmux uncramped. Sending xterm's tiny hidden-container dimensions
    // would override that and shrink the tmux session.
    term.onResize(({ cols, rows }) => {
      if (!activeRef.current || !focusedRef.current) return;
      const el = containerRef.current;
      if (!el || el.clientWidth === 0 || el.clientHeight === 0) return; // hidden
      if (transportRef.current) {
        transportRef.current.sendResize(cols, rows);
      } else {
        wsRef.current?.sendResize(sessionName, cols, rows);
      }
    });

    // Track scroll position for "scroll to bottom" button + progress bar.
    // onScroll = real user scroll action → update autoFollowRef (sticky intent).
    // onLineFeed = xterm write in progress → only update UI, NOT autoFollowRef.
    const onScrollEvent = () => {
      const buf = term.buffer.active;
      const baseY = buf.baseY;
      const viewportY = buf.viewportY;
      // Nuclear guard: viewportY=0 with scrollback content is always a bug, never user intent.
      // Nobody deliberately scrolls to the absolute top — snap back immediately.
      if (viewportY === 0 && baseY > 0) {
        autoFollowRef.current = true;
        term.scrollToBottom();
        return;
      }
      const atBottom = viewportY >= baseY || baseY === 0;
      // Always keep auto-follow on — terminal always snaps to bottom on new content.
      autoFollowRef.current = true;
      setScrolledUp(!atBottom);
      setScrollProgress(baseY > 0 ? viewportY / baseY : 1);
      setShowScrollbar(true);
      if (scrollHideTimerRef.current) clearTimeout(scrollHideTimerRef.current);
      scrollHideTimerRef.current = setTimeout(() => setShowScrollbar(false), 1500);
    };
    term.onScroll(onScrollEvent);

    termRef.current = term;
    fitRef.current = fitAddon;

    // Expose focus function so parent can restore keyboard to xterm after button clicks
    const disposeFocusFn = onFocusFn?.(() => term.focus());

    // Expose scroll-to-bottom function so parent can force-snap after sending a message
    const disposeScrollBottomFn = onScrollBottomFn?.(() => { autoFollowRef.current = true; term.scrollToBottom(); });

    // Expose fit function so parent can trigger resize on send / focus
    // Applies a fit only when xterm's own proposed dimensions actually change.
    // Comparing the container rect is not enough: font loading, zoom and DPR
    // changes move the cell metrics while the rect stays identical, and the two
    // observed elements report different rects for the same layout.
    // `force` bypasses the equality check for resume/refocus, where one explicit
    // fit is wanted even if the dimensions look unchanged.
    const applyFit = (force = false): boolean => {
      if (!activeRef.current) return false;
      const el = containerRef.current;
      // display:none ancestors report 0x0; fitting against that yields garbage
      // dimensions, so skip entirely until the element is laid out again.
      if (!el || el.clientWidth === 0 || el.clientHeight === 0) return false;
      if (!force) {
        const proposed = fitAddon.proposeDimensions?.();
        if (!proposed || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return false;
        if (proposed.cols === term.cols && proposed.rows === term.rows) return false;
      }
      fitAddon.fit();
      return true;
    };

    // At most one pending fit frame. A ResizeObserver can fire many times per
    // frame (two observed targets, layout settling after unlock) and focus can
    // fire repeatedly on unlock; queueing one callback per event is what turns a
    // resume into a burst of forced layouts.
    let pendingFitFrame: ReturnType<typeof requestFrame> | null = null;
    let pendingFitForce = false;
    const cancelPendingFit = () => {
      if (pendingFitFrame === null) return;
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pendingFitFrame as number);
      else clearTimeout(pendingFitFrame as ReturnType<typeof setTimeout>);
      pendingFitFrame = null;
    };
    const scheduleFit = (force = false) => {
      pendingFitForce = pendingFitForce || force;
      if (pendingFitFrame !== null) return;
      pendingFitFrame = requestFrame(() => {
        pendingFitFrame = null;
        const forceThisPass = pendingFitForce;
        pendingFitForce = false;
        if (applyFit(forceThisPass)) {
          // Snap to bottom after fit (reflow can reset viewportY to 0)
          term.scrollToBottom();
          autoFollowRef.current = true;
        }
      });
    };

    const doFitAndSnap = () => { scheduleFit(true); };
    const disposeFitFn = onFitFn?.(doFitAndSnap);

    // Track window blur and tab visibility deactivation separately, because
    // macOS Space / app switches can deliver blur->focus without hiding or
    // interleave hidden/blur and focus/visible in either order.
    let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null;
    let blurredAt: number | null = null;
    let forcedResumeThisCycle = false;

    const onWindowBlur = () => {
      if (blurredAt === null) blurredAt = Date.now();
      forcedResumeThisCycle = false;
    };

    const onWindowFocus = () => {
      if (!activeRef.current) {
        blurredAt = null;
        return;
      }
      // If the document is still hidden, wait for visibilityState === 'visible'
      // so we don't fit/scroll prematurely or clear hiddenAt before snapshot resync runs.
      if (document.visibilityState === 'hidden') return;

      if (needsSnapshotOnResumeRef.current) {
        needsSnapshotOnResumeRef.current = false;
        hiddenAt = null;
        blurredAt = null;
        forcedResumeThisCycle = false;
        doFitAndSnap();
        beginResync(true);
        return;
      }

      const now = Date.now();
      const blurredFor = blurredAt === null ? null : Math.max(0, now - blurredAt);
      const hiddenFor = hiddenAt === null ? null : Math.max(0, now - hiddenAt);
      blurredAt = null;

      const inactiveFor = blurredFor === null && hiddenFor === null
        ? null
        : Math.max(blurredFor ?? 0, hiddenFor ?? 0);

      if (inactiveFor !== null && inactiveFor >= VISIBILITY_RESYNC_MIN_HIDDEN_MS) {
        if (!forcedResumeThisCycle) {
          forcedResumeThisCycle = hiddenAt !== null;
          doFitAndSnap();
        }
        return;
      }

      // Short deactivation (< 3000ms) or repeat focus: avoid forced reflow/scroll;
      // scheduleFit(false) only fits when container dimensions or cols/rows changed.
      scheduleFit(false);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (hiddenAt === null) hiddenAt = Date.now();
        forcedResumeThisCycle = false;
        return;
      }
      if (document.visibilityState !== 'visible') return;

      if (needsSnapshotOnResumeRef.current) {
        needsSnapshotOnResumeRef.current = false;
        hiddenAt = null;
        blurredAt = null;
        forcedResumeThisCycle = false;
        if (!activeRef.current) return;
        doFitAndSnap();
        beginResync(true);
        return;
      }

      const now = Date.now();
      const hiddenFor = hiddenAt === null ? null : Math.max(0, now - hiddenAt);
      const blurredFor = blurredAt === null ? null : Math.max(0, now - blurredAt);
      hiddenAt = null;
      blurredAt = null;
      const alreadyForced = forcedResumeThisCycle;
      forcedResumeThisCycle = false;

      if (!activeRef.current) return;

      const inactiveFor = hiddenFor === null && blurredFor === null
        ? null
        : Math.max(hiddenFor ?? 0, blurredFor ?? 0);

      if (inactiveFor !== null && inactiveFor >= VISIBILITY_RESYNC_MIN_HIDDEN_MS) {
        if (!alreadyForced) doFitAndSnap();
        // A hidden tab is throttled hard (timers, rendering, sometimes the socket
        // itself). Whatever it missed or dropped there, the screen it comes back
        // to must be verified against the pane rather than trusted. Governed by
        // the socket client's per-session request spacing.
        if (hiddenFor !== null && hiddenFor >= VISIBILITY_RESYNC_MIN_HIDDEN_MS) {
          try {
            if (transportRef.current) transportRef.current.requestSnapshot?.();
            else wsRef.current?.sendSnapshotRequest(sessionName);
          } catch { /* the next trigger recovers */ }
        }
        return;
      }

      // Short deactivation (< 3000ms) or duplicate resume: only fit if dims changed.
      scheduleFit(false);
    };

    const onMemoryWarning = () => {
      if (!activeRef.current) {
        discardPendingRaw();
        return;
      }
      if (document.visibilityState === 'hidden') {
        const droppedBytes = pendingRawBytesRef.current > 0 || terminalWriteQueuedBytesRef.current > 0;
        const hadPendingResync = rawResyncPendingRef.current;
        clearRawFlushTimer();
        pendingRawChunksRef.current = [];
        pendingRawBytesRef.current = 0;
        terminalWriteQueueRef.current = [];
        terminalWriteQueuedBytesRef.current = 0;
        clearResyncWatchdog();
        if (droppedBytes || hadPendingResync) {
          if (transportRef.current && !transportRef.current.requestSnapshot) {
            streamTruncatedRef.current = true;
            transportRef.current.onStreamTruncated?.('memory_warning_hidden');
          } else {
            rawResyncPendingRef.current = true;
            needsSnapshotOnResumeRef.current = true;
          }
        }
        return;
      }
      if (rawResyncPendingRef.current) {
        clearRawFlushTimer();
        pendingRawChunksRef.current = [];
        pendingRawBytesRef.current = 0;
        return;
      }
      flushPendingRaw();
    };

    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('imcodes:memory-warning', onMemoryWarning);

    // NOTE: do NOT repaint linesRef.current on resize — xterm reflows natively,
    // and repainting with a stale diff buffer clobbers live PTY output (especially
    // on mobile where the viewport resizes on address bar / keyboard show/hide).
    const observer = new ResizeObserver((entries) => {
      if (!activeRef.current) return;
      // Every entry in the batch is considered, not just entries[0]: two targets
      // are observed and the interesting one is not always first. An all-zero
      // batch means a hidden ancestor — nothing to fit against.
      const laidOut = entries.some((e) => e.contentRect.width > 0 && e.contentRect.height > 0);
      if (!laidOut) return;
      scheduleFit(false);
    });
    const containerEl = containerRef.current;
    if (containerEl) {
      observer.observe(containerEl);
      // Also observe the immediate wrapper so late layout changes (for example when the
      // sub-session bar mounts after a tab switch) still trigger a fit/snap cycle.
      if (containerEl.parentElement) observer.observe(containerEl.parentElement);
    }

    return () => {
      writeGenerationRef.current += 1;
      terminalWriteInFlightRef.current = false;
      streamTruncatedRef.current = false;
      if (testWindow.__imcShellTerminal === term) delete testWindow.__imcShellTerminal;
      if (testWindow.__imcShellTerminals?.[sessionName] === term) delete testWindow.__imcShellTerminals[sessionName];
      if (fitTimer) clearTimeout(fitTimer);
      if (scrollHideTimerRef.current) {
        clearTimeout(scrollHideTimerRef.current);
        scrollHideTimerRef.current = null;
      }
      cancelPendingFit();
      discardPendingRaw();
      containerRef.current?.removeEventListener('paste', handlePaste, { capture: true });
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('imcodes:memory-warning', onMemoryWarning);
      if (typeof disposeFocusFn === 'function') disposeFocusFn();
      if (typeof disposeScrollBottomFn === 'function') disposeScrollBottomFn();
      if (typeof disposeFitFn === 'function') disposeFitFn();
      observer.disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [sessionName]); // eslint-disable-line react-hooks/exhaustive-deps

  // When WS reconnects (connected → true), re-send terminal dimensions so tmux
  // always matches xterm — prevents garbled/corrupted display (花屏).
  // Skip when hidden (chat mode) — parent handles that with 200x50.
  useEffect(() => {
    if (!connected || !active) return;
    const el = containerRef.current;
    const hidden = !el || el.clientWidth === 0 || el.clientHeight === 0; // hidden (chat mode)
    const term = termRef.current;
    const currentWs = wsRef.current;
    const t = transportRef.current;
    if (term && (t || currentWs)) {
      // Dimensions only when visible and focused: a hidden container reports 0x0
      // and an unfocused visible window must not fight the active viewer's size.
      if (!hidden && focusedRef.current) {
        if (t) t.sendResize(term.cols, term.rows);
        else currentWs?.sendResize(sessionName, term.cols, term.rows);
      }
      // The snapshot is requested either way. A view that is (re)mounted while
      // hidden used to skip it, and nothing else repaints it: a re-mount inside
      // the socket client's unsubscribe debounce reuses the live daemon
      // subscription, so no bootstrap snapshot is sent, and a later layout that
      // leaves the size unchanged produces no resize either - it stayed blank
      // or stale until the next byte happened to redraw it.
      try {
        if (t) t.requestSnapshot?.();
        else currentWs?.sendSnapshotRequest(sessionName);
      } catch { /* ignore */ }
    }
  }, [active, connected, sessionName, transport, matchedWs]);

  // When a visible unfocused terminal regains focus, sync its current visible
  // dimensions back to tmux/PTY so the remote size matches this focused viewer.
  const prevFocusedRef = useRef(focused);
  useEffect(() => {
    const regainedFocus = !prevFocusedRef.current && focused;
    prevFocusedRef.current = focused;
    if (!regainedFocus || !connected || !active) return;
    const el = containerRef.current;
    const term = termRef.current;
    if (!term || !el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
    const t = transportRef.current;
    const currentWs = wsRef.current;
    if (!t && !currentWs) return;
    fitIfVisible();
    if (t) t.sendResize(term.cols, term.rows);
    else currentWs?.sendResize(sessionName, term.cols, term.rows);
  }, [active, connected, fitIfVisible, focused, sessionName, transport, matchedWs]);

  // Restore desktop xterm focus whenever this view becomes active + focused + autoFocus (initial mount,
  // retained SubSessionWindow reactivation, or viewMode switch), without stealing focus from
  // a modal dialog or an active composer inside the same window/pane.
  useEffect(() => {
    if (isMobile || preview || readOnly || !active || !focused || autoFocus === false) return;
    const handle = requestFrame(() => {
      focusTerminalIfEligible();
    });
    return () => {
      if (typeof cancelAnimationFrame === 'function' && typeof handle === 'number') {
        cancelAnimationFrame(handle);
      } else {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      }
    };
  }, [active, autoFocus, focused, focusTerminalIfEligible, isMobile, preview, readOnly, sessionName]);

  // Raw PTY bytes: feed directly into xterm.js.
  // Use useEffect so cleanup properly unsubscribes this specific handler instance,
  // allowing multiple TerminalViews for the same session (e.g. preview card + window).
  useEffect(() => {
    if ((!transport && !matchedWs) || !active) return;
    streamTruncatedRef.current = false;
    const generation = ++rawSubscriptionGenerationRef.current;
    const guardedRawWrite = (data: Uint8Array) => {
      if (!activeRef.current || generation !== rawSubscriptionGenerationRef.current) return;
      enqueueRawWrite(data);
    };
    const unsub = transport
      ? transport.onRawOutput(guardedRawWrite)
      : matchedWs!.onTerminalRaw(sessionName, guardedRawWrite);
    const unsubReplay = transport?.onRawReplay
      ? transport.onRawReplay((data) => {
          if (!activeRef.current || generation !== rawSubscriptionGenerationRef.current) return;
          writeTerminal(data, true, true, true);
        })
      : matchedWs?.onTerminalRawReplay?.(sessionName, (data) => {
          if (!activeRef.current || generation !== rawSubscriptionGenerationRef.current) return;
          writeTerminal(data, true, true, true);
        });
    return () => {
      unsub();
      unsubReplay?.();
      if (rawSubscriptionGenerationRef.current === generation) rawSubscriptionGenerationRef.current++;
      streamTruncatedRef.current = false;
      discardPendingRaw();
    };
  }, [active, discardPendingRaw, enqueueRawWrite, writeTerminal, matchedWs, sessionName, transport]);

  // Handle terminal.stream_reset — reset xterm state so stale ANSI doesn't corrupt (Task 5.4)
  useEffect(() => {
    if (!matchedWs || !active || typeof matchedWs.onMessage !== 'function') return;
    const generation = ++controlSubscriptionGenerationRef.current;
    const unsub = matchedWs.onMessage((msg) => {
      if (generation !== controlSubscriptionGenerationRef.current || !activeRef.current) return;
      if (msg.type === TERMINAL_CONTROL.RECOVERY_EXHAUSTED && msg.session === sessionName) {
        setRecoveryError(true);
        return;
      }
      if (msg.type === TERMINAL_CONTROL.STREAM_RESET && msg.session === sessionName) {
        discardPendingRaw();
        writeGenerationRef.current += 1;
        terminalWriteInFlightRef.current = false;
        termRef.current?.reset();
        linesRef.current = [];
        // The picture can no longer be trusted. Painting the raw bytes that keep
        // arriving mid-stream onto the blank screen just produces a half-drawn
        // one, so wait for the snapshot the socket client is already requesting
        // (and keep asking if it never comes).
        beginResync(false);
      }
    });
    return () => {
      unsub();
      if (controlSubscriptionGenerationRef.current === generation) controlSubscriptionGenerationRef.current++;
    };
  }, [active, beginResync, discardPendingRaw, matchedWs, sessionName]);

  const applyDiff = useCallback((diff: TerminalDiff) => {
    if (!activeRef.current) return;
    const term = termRef.current;
    if (!term) return;
    if (
      previewRef.current
      && !diff.fullFrame
      && lastRawWriteAtRef.current > 0
      && Date.now() - lastRawWriteAtRef.current < PREVIEW_DIFF_SUPPRESS_AFTER_RAW_MS
    ) {
      return;
    }

    // `rows` and every `lineIdx` arrive over the wire and are bounded before any
    // array grows (see applyDiffToRows / resolveDiffRows in terminal-frame.ts).
    const { rows } = resolveDiffRows(diff.rows);
    linesRef.current = applyDiffToRows(linesRef.current, diff);

    if (diff.fullFrame) {
      // Full frame: repaint the whole screen AND restore what the raw bytes that
      // follow assume (cursor cell, alternate screen) - see terminal-frame.ts.
      writeTerminal(fullFrameWriteFromDiff(diff, linesRef.current), true);
    } else if (diff.lines.length > 0) {
      // Partial update: only write changed lines using cursor addressing
      let buf = '';
      for (const [lineIdx, content] of diff.lines) {
        // Same predicate as the line-array path above. Bounding only by
        // TERMINAL_MAX_ROWS was not enough: the array path additionally slices
        // to `rows`, so a lineIdx between rows and the max was dropped from the
        // array yet still written to xterm — the two disagreed about which rows
        // exist, and the write addressed a row outside the declared screen.
        if (!isRenderableLineIndex(lineIdx, rows)) continue;
        // CSI row;col H — 1-based row addressing
        buf += `\x1b[${lineIdx + 1};1H${content}\x1b[K`;
      }
      writeTerminal(buf);
    }

    // Always scroll to bottom on new content (fullFrame handles its own scroll internally).
    //
    // Single-flight. This is the highest-frequency frame scheduler in the
    // component: one `terminal.diff` arrives per PTY update, and diffs keep
    // arriving while the display is asleep because WebSocket messages are I/O,
    // not throttled timers. `requestAnimationFrame` on the other hand does not
    // run at all with no frames being produced, so a naive rAF-per-diff builds
    // an unbounded backlog for the whole lock and the browser executes every
    // one of them inside the first frame after unlock.
    if (!diff.fullFrame) scheduleScrollToBottom();
  }, [scheduleScrollToBottom, writeTerminal]);

  const applyHistory = useCallback((content: string) => {
    if (!activeRef.current) return;
    const term = termRef.current;
    if (!term || !content) return;
    // Write history into scrollback as a single batched write to reduce main-thread churn.
    // We use the normal buffer — history goes above current viewport.
    const historyLines = content.split('\n');
    const batch = historyLines.map((l) => l + '\r\n').join('');
    writeTerminal(batch);
  }, [writeTerminal]);

  useEffect(() => {
    const generation = ++diffSubscriptionGenerationRef.current;
    const guardedApplyDiff = (diff: TerminalDiff) => {
      if (generation !== diffSubscriptionGenerationRef.current || !activeRef.current) return;
      applyDiff(diff);
    };
    const unregister = onDiff?.(guardedApplyDiff);
    return () => {
      if (diffSubscriptionGenerationRef.current === generation) diffSubscriptionGenerationRef.current++;
      if (typeof unregister === 'function') unregister();
    };
  }, [applyDiff, onDiff]);

  useEffect(() => {
    const unregister = onHistory?.(applyHistory);
    return () => {
      if (typeof unregister === 'function') unregister();
    };
  }, [applyHistory, onHistory]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.disableStdin = Boolean(readOnly) || (isMobileRef.current && !mobileInput);
    }
  }, [readOnly, mobileInput]);

  useEffect(() => {
    if (active) return;
    if (scrollHideTimerRef.current) {
      clearTimeout(scrollHideTimerRef.current);
      scrollHideTimerRef.current = null;
    }
    setShowScrollbar(false);
    setScrolledUp(false);
    setScrollProgress(1);
  }, [active]);

  const scrollToBottom = () => {
    // Re-enter auto-follow mode (State 2) before scrolling
    autoFollowRef.current = true;
    termRef.current?.scrollToBottom();
  };

  return (
    <div class="terminal-wrap" style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>
      {readOnly && readOnlyHint && (
        <div
          role="status"
          data-testid="terminal-readonly-hint"
          style={{
            position: 'absolute',
            top: 8,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 4,
            padding: '4px 10px',
            borderRadius: 6,
            background: 'rgba(15, 23, 42, 0.9)',
            border: '1px solid #334155',
            color: '#cbd5e1',
            fontSize: 12,
            pointerEvents: 'none',
            maxWidth: 'calc(100% - 24px)',
            textAlign: 'center',
          }}
        >
          {readOnlyHint}
        </div>
      )}
      <div
        ref={containerRef}
        class="terminal-container"
        style={{ width: '100%', height: '100%', overflow: 'hidden' }}
        onMouseDown={isMobile ? undefined : () => {
          if (!readOnly) termRef.current?.focus();
        }}
        onClick={isMobile ? undefined : () => {
          fitIfVisible();
          if (!readOnly && focusedRef.current) termRef.current?.focus();
        }}
        onTouchStart={isMobile ? (e) => {
          isTouchingRef.current = true;
          const t = e.touches[0];
          if (t) touchStartPosRef.current = { x: t.clientX, y: t.clientY };
          if (readOnly || !mobileInput) e.preventDefault(); // block keyboard popup when readOnly or non-shell
        } : undefined}
        onTouchEnd={isMobile ? (e) => {
          isTouchingRef.current = false;
          lastTouchEndRef.current = Date.now();
          const startPos = touchStartPosRef.current;
          touchStartPosRef.current = null;
          // Tap (not scroll) when interactive: delegate to onMobileTap if provided, otherwise focus xterm when mobileInput is enabled
          if (!readOnly && startPos) {
            const t = e.changedTouches[0];
            if (!t) return;
            const dx = Math.abs(t.clientX - startPos.x);
            const dy = Math.abs(t.clientY - startPos.y);
            if (dx < 10 && dy < 10) {
              if (onMobileTapRef.current) {
                onMobileTapRef.current();
              } else if (mobileInput && termRef.current) {
                termRef.current.focus();
              }
            }
          }
        } : undefined}
        onTouchCancel={isMobile ? () => {
          isTouchingRef.current = false;
          lastTouchEndRef.current = Date.now();
          touchStartPosRef.current = null;
        } : undefined}
      />

      {/* Scroll progress bar — right edge, only visible while scrolling */}
      {showScrollbar && (
        <div class="term-scroll-track">
          <div class="term-scroll-thumb" style={{ top: `${scrollProgress * 100}%` }} />
        </div>
      )}

      {/* Scroll to bottom button */}
      {scrolledUp && (
        <button class="term-scroll-bottom" onClick={scrollToBottom} title={t('p2p.discussions.scroll_bottom')}>
          ↓
        </button>
      )}

      {recoveryError && (
        <div
          role="alert"
          data-testid="terminal-recovery-error"
          style={{
            position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
            justifyContent: 'center', flexDirection: 'column', gap: 12,
            background: 'rgba(15, 15, 19, 0.94)', color: '#e2e8f0', padding: 24,
            textAlign: 'center', zIndex: 3,
          }}
        >
          <div>{t('session.terminal_recovery_exhausted')}</div>
          <button
            type="button"
            class="btn"
            onClick={() => { setRecoveryError(false); onRestart?.(); }}
          >
            {t('session.terminal_restart')}
          </button>
        </div>
      )}
    </div>
  );
}
