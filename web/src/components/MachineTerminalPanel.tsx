import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MACHINE_TERMINAL_ERROR,
  MACHINE_TERMINAL_MSG,
  MACHINE_TERMINAL_SHELLS,
  decodeMachineTerminalBytes,
  type MachineTerminalDaemonMessage,
  type MachineTerminalShell,
} from '@shared/machine-terminal.js';
import type { MachineListItem } from '../api/machines.js';
import { getApiBaseUrl } from '../api.js';
import {
  canOpenMachineTerminal,
  canReattachMachineTerminal,
  clampMachineTerminalDims,
  clearMachineTerminalRecoveryClue,
  createMachineTerminalId,
  readMachineTerminalRecoveryClue,
  readPendingMachineTerminalCloses,
  recordPendingMachineTerminalClose,
  removePendingMachineTerminalClose,
  resolveMachineTerminalAccountScope,
  resolveMachineTerminalDisabledReason,
  writeMachineTerminalLastShell,
  writeMachineTerminalRecoveryClue,
} from '../controlled-node-terminal.js';
import { openMachineTerminalWindow } from '../machine-terminal-window.js';
import {
  disposePendingCloseDelivererIfEmpty,
  handoffWsForPendingMachineTerminalCloses,
} from '../machine-terminal-close-deliverer.js';
import { isMobileDevice, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { isNative } from '../native.js';
import { WsClient } from '../ws-client.js';
import { resolveMobileFloatingPanelZIndex } from '../window-stack.js';
import { ControlledNodeMachineMenu } from './ControlledNodeMachineMenu.js';
import { FloatingPanel } from './FloatingPanel.js';
import {
  rememberMinimizeOrigin,
  RemoteDesktopMinimizedDock,
  type RemoteDesktopMinimizeOrigin,
} from './RemoteDesktopMinimizedDock.js';
import { TerminalView, type TerminalTransport } from './TerminalView.js';
import { MobileComputerKeyboard } from './MobileComputerKeyboard.js';
import {
  COMPACT_MOBILE_KEYBOARD_CONTAINER_HEIGHT_PX,
  computeMobileKeyboardMaxHeight,
  encodeImeEditingKeyToTerminalInput,
  encodeRemoteDesktopKeyToTerminalInput,
  resolveRemoteDesktopTargetPlatform,
} from '../remote-desktop-keyboard.js';

export interface MachineTerminalTab {
  tabId: string;
  machine: MachineListItem;
  shell: MachineTerminalShell;
}

export type MachineTerminalStatus =
  | 'connecting'
  | 'opening'
  | 'open'
  | 'reconnecting'
  | 'exited'
  | 'error';

export interface MachineTerminalSessionProps {
  machine: MachineListItem;
  shell: MachineTerminalShell;
  isActive: boolean;
  isMobile: boolean;
  standalone?: boolean;
  compactMobileChrome?: boolean;
  recoveryKey?: string;
  authUserId?: string | null;
  wsFactory?: (machine: MachineListItem) => WsClient;
  onShellChange: (shell: MachineTerminalShell) => void;
  onPopOut?: () => void;
  onMobileKeyboardControlChange?: (state: {
    keyboardOpen: boolean;
    readOnly: boolean;
    paste: () => void;
    toggleKeyboard: () => void;
  }) => void;
}

function observeContainerResize(
  el: HTMLElement | null,
  onResize: () => void,
): () => void {
  const resizeObs = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  if (resizeObs && el) {
    resizeObs.observe(el);
  }
  window.addEventListener('resize', onResize);
  window.visualViewport?.addEventListener('resize', onResize);
  return () => {
    resizeObs?.disconnect();
    window.removeEventListener('resize', onResize);
    window.visualViewport?.removeEventListener('resize', onResize);
  };
}

function MachineTerminalMobileActionButtons({
  readOnly,
  keyboardOpen,
  compact = false,
  onPaste,
  onToggleKeyboard,
  pasteLabel,
  keyboardLabel,
}: {
  readOnly: boolean;
  keyboardOpen: boolean;
  compact?: boolean;
  onPaste: () => void;
  onToggleKeyboard: () => void;
  pasteLabel: string;
  keyboardLabel: string;
}) {
  const compactClass = compact ? ' machine-terminal-compact-btn' : '';
  return (
    <>
      <button
        type="button"
        class={`machine-terminal-quick-btn${compactClass} machine-terminal-keyboard-btn${keyboardOpen ? ' is-active' : ''}`}
        data-testid="machine-terminal-virtual-keyboard-btn"
        disabled={readOnly}
        aria-label={keyboardLabel}
        aria-expanded={keyboardOpen}
        aria-pressed={keyboardOpen}
        onMouseDown={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          if (e.button !== undefined && e.button !== 0) return;
          e.preventDefault();
        }}
        onClick={onToggleKeyboard}
      >
        ⌨
      </button>
      <button
        type="button"
        class={`machine-terminal-quick-btn${compactClass}`}
        disabled={readOnly}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onPaste}
      >
        {pasteLabel}
      </button>
    </>
  );
}

interface QuickKeyDef {
  id: string;
  labelKey?: string;
  fallbackLabel: string;
  seq: string;
}

const MOBILE_QUICK_KEYS: QuickKeyDef[] = [
  { id: 'esc', fallbackLabel: 'Esc', seq: '\x1b' },
  { id: 'tab', fallbackLabel: 'Tab', seq: '\t' },
  { id: 'ctrl-c', fallbackLabel: 'Ctrl+C', seq: '\x03' },
  { id: 'ctrl-d', fallbackLabel: 'Ctrl+D', seq: '\x04' },
  { id: 'ctrl-z', fallbackLabel: 'Ctrl+Z', seq: '\x1a' },
  { id: 'up', fallbackLabel: '↑', seq: '\x1b[A' },
  { id: 'down', fallbackLabel: '↓', seq: '\x1b[B' },
  { id: 'left', fallbackLabel: '←', seq: '\x1b[D' },
  { id: 'right', fallbackLabel: '→', seq: '\x1b[C' },
];

const MAX_PRESUB_OUTPUT_BYTES = 64 * 1024;
const MACHINE_TERMINAL_STARTUP_TIMEOUT_MS = 15_000;
export const MACHINE_TERMINAL_RECOVERY_STABLE_MS = 5_000;

function formatErrorText(
  code: string,
  detail: string | undefined,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const keyMap: Record<string, [string, string]> = {
    [MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN]: ['machine_terminal.error_unauthorized', 'You do not have permission to open an interactive terminal on this node.'],
    [MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED]: ['machine_terminal.error_unauthorized', 'You do not have permission to open an interactive terminal on this node.'],
    [MACHINE_TERMINAL_ERROR.EXEC_DISABLED]: ['controlled_nodes.exec_off', 'Exec disabled'],
    [MACHINE_TERMINAL_ERROR.TARGET_OFFLINE]: ['controlled_nodes.offline', 'Offline'],
    [MACHINE_TERMINAL_ERROR.UNSUPPORTED]: ['machine_terminal.capability_unavailable', 'Interactive terminal requires a newer edge daemon (machine.terminal.v1).'],
    [MACHINE_TERMINAL_ERROR.UNSUPPORTED_SHELL]: ['machine_terminal.error_invalid_shell', 'The requested shell is invalid or unavailable on this host.'],
    [MACHINE_TERMINAL_ERROR.INVALID_CWD]: ['machine_terminal.error_invalid_cwd', 'The requested working directory is invalid.'],
    [MACHINE_TERMINAL_ERROR.BUSY]: ['machine_terminal.error_too_many_terminals', 'Too many open terminal sessions on this node. Close another terminal and try again.'],
    [MACHINE_TERMINAL_ERROR.RATE_LIMITED]: ['machine_terminal.error_too_many_terminals', 'Too many open terminal sessions on this node. Close another terminal and try again.'],
    [MACHINE_TERMINAL_ERROR.SPAWN_FAILED]: ['machine_terminal.error_spawn_failed', 'Failed to spawn shell process on this node.'],
    [MACHINE_TERMINAL_ERROR.IO_ERROR]: ['machine_terminal.error_pty_write_failed', 'Failed to send input to the remote terminal.'],
    [MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE]: ['machine_terminal.error_pty_write_failed', 'Failed to send input to the remote terminal.'],
    [MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED]: ['machine_terminal.error_daemon_disconnected', 'Controlled node went offline.'],
    [MACHINE_TERMINAL_ERROR.NOT_FOUND]: ['machine_terminal.error_not_found', 'Terminal session not found or already closed.'],
  };
  const entry = keyMap[code];
  const base = entry
    ? t(entry[0], { defaultValue: entry[1] })
    : t('machine_terminal.error_generic', { defaultValue: 'Interactive terminal error ({{code}})', code });
  return detail && detail !== code ? `${base} (${detail})` : base;
}

export function MachineTerminalSession({
  machine,
  shell,
  isActive,
  isMobile,
  standalone = false,
  compactMobileChrome = false,
  recoveryKey,
  authUserId,
  wsFactory,
  onShellChange,
  onPopOut,
  onMobileKeyboardControlChange,
}: MachineTerminalSessionProps) {
  const { t } = useTranslation();
  const [generation, setGeneration] = useState(0);
  const [status, setStatus] = useState<MachineTerminalStatus>('connecting');
  const [wsConnected, setWsConnected] = useState(false);
  const [resolvedShell, setResolvedShell] = useState<string | null>(null);
  const [pid, setPid] = useState<number | null>(null);
  const [exitInfo, setExitInfo] = useState<{ exitCode: number | null; signal?: string | null; reason?: string } | null>(null);
  const [errorInfo, setErrorInfo] = useState<{ code: string; message?: string } | null>(null);
  const [mobileKeyboardOpen, setMobileKeyboardOpen] = useState(false);
  const [mobileKeyboardMaxHeight, setMobileKeyboardMaxHeight] = useState<number | null>(null);
  const [standaloneCompactKeyboard, setStandaloneCompactKeyboard] = useState(false);
  const sessionRootRef = useRef<HTMLDivElement>(null);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const mobileKeyboardOpenRef = useRef(false);
  mobileKeyboardOpenRef.current = mobileKeyboardOpen;

  const accountScope = resolveMachineTerminalAccountScope(machine.accountUserId, authUserId);
  const reattachCapable = canReattachMachineTerminal(machine);
  const shellKey = `${accountScope}:${machine.serverId}:${shell}`;
  const prevShellKeyRef = useRef(shellKey);
  const skipClueForKeyRef = useRef<{ key: string; generation: number } | null>(null);
  const explicitResetCleanupRef = useRef(false);
  const staleFallbackCleanupRef = useRef(false);
  const recoveryGuardRef = useRef<{
    key: string;
    openTried: boolean;
    retriedSessions: Set<string>;
  }>({ key: shellKey, openTried: false, retriedSessions: new Set() });
  if (prevShellKeyRef.current !== shellKey) {
    prevShellKeyRef.current = shellKey;
    skipClueForKeyRef.current = null;
    recoveryGuardRef.current = { key: shellKey, openTried: false, retriedSessions: new Set() };
  }
  const shouldSkipClue =
    skipClueForKeyRef.current?.key === shellKey
    && skipClueForKeyRef.current?.generation === generation;

  const { initialClue, terminalId } = useMemo(() => {
    const clue = reattachCapable && !shouldSkipClue
      ? readMachineTerminalRecoveryClue({
          recoveryKey,
          serverId: machine.serverId,
          accountScope,
          shell,
        })
      : null;
    return {
      initialClue: clue,
      terminalId: clue?.terminalId ?? createMachineTerminalId(),
    };
  }, [accountScope, generation, machine.serverId, reattachCapable, recoveryKey, shell, shouldSkipClue]);

  const wsRef = useRef<WsClient | null>(null);
  const statusRef = useRef<MachineTerminalStatus>(status);
  statusRef.current = status;
  const currentTerminalIdRef = useRef(terminalId);
  currentTerminalIdRef.current = terminalId;
  const activeGenRef = useRef(0);
  const openSentRef = useRef(false);
  const openedRef = useRef(false);
  const openedOnceRef = useRef(Boolean(initialClue));
  const resumableRef = useRef(Boolean(initialClue));
  const resumableRequestedRef = useRef(Boolean(initialClue) || reattachCapable);
  const legacyOpenFallbackRef = useRef(false);
  const sessionIdRef = useRef<string | null>(initialClue?.sessionId ?? null);
  const lastSeqRef = useRef(0);
  const attachInFlightRef = useRef(false);
  const pendingSnapshotSeqRef = useRef<number | null>(null);
  const needSnapshotRetryRef = useRef(false);
  const lastOpenedDimsRef = useRef<{ cols: number; rows: number } | null>(null);
  const unloadingRef = useRef(false);
  const snapshotBufRef = useRef<{
    seq: number;
    totalChunks: number;
    parts: Array<Uint8Array | null>;
    received: number;
  } | null>(null);
  const latestDimsRef = useRef<{ cols: number; rows: number } | null>(null);
  const rawListenersRef = useRef<{ terminalId: string; listeners: Set<(data: Uint8Array) => void> }>({
    terminalId: '',
    listeners: new Set(),
  });
  if (rawListenersRef.current.terminalId !== terminalId) {
    rawListenersRef.current = { terminalId, listeners: new Set() };
  }
  const rawReplayListenersRef = useRef<{ terminalId: string; listeners: Set<(data: Uint8Array) => void> }>({
    terminalId: '',
    listeners: new Set(),
  });
  if (rawReplayListenersRef.current.terminalId !== terminalId) {
    rawReplayListenersRef.current = { terminalId, listeners: new Set() };
  }
  const bufferedRawRef = useRef<{ chunks: Uint8Array[]; bytes: number; gen: number }>({
    chunks: [],
    bytes: 0,
    gen: 0,
  });
  const bufferedReplayRef = useRef<{ data: Uint8Array | null; gen: number }>({
    data: null,
    gen: 0,
  });
  const activeSessionRef = useRef<{ terminalId: string; ws: WsClient } | null>(null);
  const focusTerminalRef = useRef<(() => void) | null>(null);
  const fitTerminalRef = useRef<(() => void) | null>(null);
  const closedManuallyRef = useRef(false);
  const liveSessionOpenedInGenRef = useRef(false);
  const lastRequestWasAttachRef = useRef(false);
  const triggerAttachRef = useRef<((forceSnapshot?: boolean) => void) | null>(null);
  const resetSessionActionRef = useRef<(() => void) | null>(null);

  const maybeOpenOrAttach = useCallback((forceSnapshot = false) => {
    const ws = wsRef.current;
    if (!ws || !ws.connected || closedManuallyRef.current) return;
    const dims = latestDimsRef.current ?? { cols: 80, rows: 24 };
    const clamped = clampMachineTerminalDims(dims.cols, dims.rows);
    const requestId = `req_${terminalId}`;

    const isPendingResumableOpen =
      resumableRequestedRef.current
      && openSentRef.current
      && statusRef.current === 'reconnecting';
    if ((resumableRef.current || isPendingResumableOpen) && (sessionIdRef.current || openedOnceRef.current || isPendingResumableOpen)) {
      if (attachInFlightRef.current && !forceSnapshot) return;
      if (typeof ws.attachMachineTerminal !== 'function') return;
      const wantSnapshot = forceSnapshot || needSnapshotRetryRef.current;
      const sent = ws.attachMachineTerminal({
        terminalId,
        ...(sessionIdRef.current ? { sessionId: sessionIdRef.current } : {}),
        cols: clamped.cols,
        rows: clamped.rows,
        afterSeq: wantSnapshot ? 0 : lastSeqRef.current,
        ...(wantSnapshot ? { forceSnapshot: true } : {}),
        requestId,
      });
      if (sent) {
        lastRequestWasAttachRef.current = true;
        attachInFlightRef.current = true;
        openSentRef.current = true;
        if (statusRef.current === 'connecting') {
          statusRef.current = 'reconnecting';
          setStatus('reconnecting');
        }
      }
      return;
    }

    if (openSentRef.current || statusRef.current !== 'connecting') return;
    const requestResumable = reattachCapable && !legacyOpenFallbackRef.current;
    resumableRequestedRef.current = requestResumable;
    const sent = ws.openMachineTerminal({
      terminalId,
      cols: clamped.cols,
      rows: clamped.rows,
      shell,
      requestId,
      ...(requestResumable ? { resumable: true } : {}),
    });
    if (sent) {
      lastRequestWasAttachRef.current = false;
      openSentRef.current = true;
      statusRef.current = 'opening';
      setStatus('opening');
    }
  }, [reattachCapable, shell, terminalId]);

  useEffect(() => {
    const gen = ++activeGenRef.current;
    openSentRef.current = false;
    openedRef.current = false;
    liveSessionOpenedInGenRef.current = false;
    lastRequestWasAttachRef.current = false;
    closedManuallyRef.current = false;
    explicitResetCleanupRef.current = false;
    staleFallbackCleanupRef.current = false;
    unloadingRef.current = false;
    attachInFlightRef.current = false;
    pendingSnapshotSeqRef.current = null;
    needSnapshotRetryRef.current = false;
    lastOpenedDimsRef.current = null;
    snapshotBufRef.current = null;
    resumableRef.current = Boolean(initialClue);
    resumableRequestedRef.current = Boolean(initialClue) || (reattachCapable && !legacyOpenFallbackRef.current);
    if (initialClue && initialClue.terminalId === terminalId) {
      sessionIdRef.current = initialClue.sessionId;
      openedOnceRef.current = true;
      lastSeqRef.current = 0;
    } else {
      sessionIdRef.current = null;
      openedOnceRef.current = false;
      lastSeqRef.current = 0;
    }
    bufferedRawRef.current = { chunks: [], bytes: 0, gen };
    bufferedReplayRef.current = { data: null, gen };
    statusRef.current = 'connecting';
    setStatus('connecting');
    setResolvedShell(null);
    setPid(null);
    setExitInfo(null);
    setErrorInfo(null);

    const ws = wsFactory
      ? wsFactory(machine)
      : new WsClient(getApiBaseUrl(), machine.serverId, {
          accountUserId: machine.accountUserId ?? null,
        });
    wsRef.current = ws;
    activeSessionRef.current = { terminalId, ws };
    setWsConnected(ws.connected);

    let startupTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let stabilityTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    const clearStartupTimer = () => {
      if (startupTimer !== null) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
    };
    const clearReconnectRetry = () => {
      if (reconnectRetryTimer !== null) {
        clearTimeout(reconnectRetryTimer);
        reconnectRetryTimer = null;
      }
    };
    const clearStabilityTimer = () => {
      if (stabilityTimer !== null) {
        clearTimeout(stabilityTimer);
        stabilityTimer = null;
      }
    };
    const armStabilityTimer = () => {
      clearStabilityTimer();
      if (!recoveryGuardRef.current.openTried && recoveryGuardRef.current.retriedSessions.size === 0) {
        return;
      }
      stabilityTimer = setTimeout(() => {
        stabilityTimer = null;
        if (gen !== activeGenRef.current || closedManuallyRef.current) return;
        if (statusRef.current === 'open' && openedRef.current) {
          recoveryGuardRef.current = { key: shellKey, openTried: false, retriedSessions: new Set() };
        }
      }, MACHINE_TERMINAL_RECOVERY_STABLE_MS);
    };

    const flushPendingCloses = () => {
      if (gen !== activeGenRef.current || !ws.connected) return;
      const alreadyFlushed = (ws as { consumeFlushedMachineTerminalCloseIds?: () => string[] })
        .consumeFlushedMachineTerminalCloseIds?.() ?? [];
      for (const id of alreadyFlushed) {
        removePendingMachineTerminalClose({
          terminalId: id,
          serverId: machine.serverId,
          accountScope,
        });
      }
      const pending = readPendingMachineTerminalCloses({
        serverId: machine.serverId,
        accountScope,
      });
      for (const item of pending) {
        if (ws.closeMachineTerminal(item.terminalId, item.reason)) {
          removePendingMachineTerminalClose({
            terminalId: item.terminalId,
            serverId: machine.serverId,
            accountScope,
          });
        }
      }
      disposePendingCloseDelivererIfEmpty(machine.serverId, accountScope);
    };

    const sendOrPersistClose = (reason: string) => {
      const targetId = ws.connected ? terminalId : (sessionIdRef.current ?? terminalId);
      const wasResumable = resumableRef.current || Boolean(sessionIdRef.current) || (resumableRequestedRef.current && openSentRef.current);
      const sent = ws.closeMachineTerminal(targetId, reason);
      if (!sent && wasResumable) {
        recordPendingMachineTerminalClose({
          terminalId: sessionIdRef.current ?? terminalId,
          reason,
          serverId: machine.serverId,
          accountScope,
          accountUserId: machine.accountUserId ?? null,
        });
      }
    };

    const armStartupTimer = () => {
      clearStartupTimer();
      startupTimer = setTimeout(() => {
        startupTimer = null;
        if (gen !== activeGenRef.current) return;
        if (
          statusRef.current === 'connecting'
          || statusRef.current === 'opening'
          || statusRef.current === 'reconnecting'
        ) {
          if (
            (resumableRef.current && (openedOnceRef.current || Boolean(sessionIdRef.current)))
            || (resumableRequestedRef.current && openSentRef.current)
          ) {
            attachInFlightRef.current = false;
            if (pendingSnapshotSeqRef.current !== null) {
              needSnapshotRetryRef.current = true;
              pendingSnapshotSeqRef.current = null;
              snapshotBufRef.current = null;
            }
            statusRef.current = 'reconnecting';
            setStatus('reconnecting');
            scheduleReconnectRetry();
            return;
          }
          failGeneration(MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED, 'startup_timeout', 'startup_timeout');
        }
      }, MACHINE_TERMINAL_STARTUP_TIMEOUT_MS);
    };

    const scheduleReconnectRetry = () => {
      if (gen !== activeGenRef.current || closedManuallyRef.current) return;
      clearReconnectRetry();
      const delayMs = Math.min(1_500 * (2 ** reconnectAttempt), 5_000);
      reconnectAttempt += 1;
      reconnectRetryTimer = setTimeout(() => {
        reconnectRetryTimer = null;
        if (gen !== activeGenRef.current || closedManuallyRef.current) return;
        if (ws.connected && (statusRef.current === 'reconnecting' || statusRef.current === 'connecting')) {
          maybeOpenOrAttach();
          armStartupTimer();
        }
      }, delayMs);
    };

    const failGeneration = (code: string, message?: string, closeReason?: string) => {
      if (gen !== activeGenRef.current) return;
      clearStartupTimer();
      clearReconnectRetry();
      clearStabilityTimer();
      attachInFlightRef.current = false;
      closedManuallyRef.current = true;
      openedRef.current = false;
      bufferedRawRef.current = { chunks: [], bytes: 0, gen };
      bufferedReplayRef.current = { data: null, gen };
      const expectedSessionId = sessionIdRef.current ?? initialClue?.sessionId ?? undefined;
      clearMachineTerminalRecoveryClue({
        recoveryKey,
        serverId: machine.serverId,
        accountScope,
        shell,
        ...(expectedSessionId ? { expectedSessionId } : {}),
        expectedTerminalId: terminalId,
      });
      if (code === MACHINE_TERMINAL_ERROR.UNSUPPORTED_SHELL && shell !== 'default') {
        writeMachineTerminalLastShell({
          serverId: machine.serverId,
          accountScope,
          shell: 'default',
        });
      }
      statusRef.current = 'error';
      if (closeReason) {
        sendOrPersistClose(closeReason);
      }
      setStatus('error');
      setErrorInfo({ code, ...(message ? { message } : {}) });
    };

    const tryRecoverFromDeadSession = (failedSessionId: string | null): boolean => {
      if (gen !== activeGenRef.current) return false;
      clearStabilityTimer();
      clearMachineTerminalRecoveryClue({
        recoveryKey,
        serverId: machine.serverId,
        accountScope,
        shell,
        ...(failedSessionId ? { expectedSessionId: failedSessionId } : {}),
        expectedTerminalId: terminalId,
      });
      const latestClue = reattachCapable
        ? readMachineTerminalRecoveryClue({
            recoveryKey,
            serverId: machine.serverId,
            accountScope,
            shell,
          })
        : null;
      if (latestClue && latestClue.sessionId !== failedSessionId) {
        if (recoveryGuardRef.current.retriedSessions.has(latestClue.sessionId)) {
          return false;
        }
        recoveryGuardRef.current.retriedSessions.add(latestClue.sessionId);
        skipClueForKeyRef.current = null;
      } else {
        if (recoveryGuardRef.current.openTried) {
          return false;
        }
        recoveryGuardRef.current.openTried = true;
        skipClueForKeyRef.current = { key: shellKey, generation: generation + 1 };
      }
      clearStartupTimer();
      clearReconnectRetry();
      attachInFlightRef.current = false;
      closedManuallyRef.current = true;
      openedRef.current = false;
      staleFallbackCleanupRef.current = true;
      sessionIdRef.current = null;
      openedOnceRef.current = false;
      resumableRef.current = false;
      lastRequestWasAttachRef.current = false;
      statusRef.current = 'connecting';
      setStatus('connecting');
      setExitInfo(null);
      setErrorInfo(null);
      setGeneration((g) => g + 1);
      return true;
    };

    resetSessionActionRef.current = () => {
      if (gen !== activeGenRef.current) return;
      clearStartupTimer();
      clearReconnectRetry();
      clearStabilityTimer();
      attachInFlightRef.current = false;
      clearMachineTerminalRecoveryClue({
        recoveryKey,
        serverId: machine.serverId,
        accountScope,
        shell,
      });
      if (statusRef.current !== 'exited' && statusRef.current !== 'error') {
        sendOrPersistClose('user_reset');
      }
      closedManuallyRef.current = true;
      openedRef.current = false;
      explicitResetCleanupRef.current = true;
      skipClueForKeyRef.current = { key: shellKey, generation: generation + 1 };
      sessionIdRef.current = null;
      openedOnceRef.current = false;
      resumableRef.current = false;
      legacyOpenFallbackRef.current = false;
      lastRequestWasAttachRef.current = false;
      recoveryGuardRef.current = { key: shellKey, openTried: false, retriedSessions: new Set() };
      statusRef.current = 'connecting';
      setStatus('connecting');
      setExitInfo(null);
      setErrorInfo(null);
      setGeneration((g) => g + 1);
    };

    triggerAttachRef.current = (forceSnapshot = false) => {
      if (gen !== activeGenRef.current || closedManuallyRef.current) return;
      maybeOpenOrAttach(forceSnapshot);
      armStartupTimer();
    };

    armStartupTimer();

    const unsubEvents = ws.onMachineTerminalEvent(terminalId, (msg: MachineTerminalDaemonMessage) => {
      if (gen !== activeGenRef.current || closedManuallyRef.current) return;
      if (msg.type === MACHINE_TERMINAL_MSG.OPENED) {
        clearReconnectRetry();
        reconnectAttempt = 0;
        attachInFlightRef.current = false;
        snapshotBufRef.current = null;
        liveSessionOpenedInGenRef.current = true;
        const confirmedResumable = msg.resumable === true;
        resumableRef.current = confirmedResumable;
        resumableRequestedRef.current = confirmedResumable;
        openedOnceRef.current = true;
        if (typeof msg.sessionId === 'string' && msg.sessionId) {
          sessionIdRef.current = msg.sessionId;
        }
        if (confirmedResumable && sessionIdRef.current) {
          writeMachineTerminalRecoveryClue(recoveryKey, {
            terminalId,
            sessionId: sessionIdRef.current,
            shell,
            serverId: machine.serverId,
            accountScope,
          });
        } else {
          clearMachineTerminalRecoveryClue({
            recoveryKey,
            serverId: machine.serverId,
            accountScope,
            shell,
            ...(sessionIdRef.current ? { expectedSessionId: sessionIdRef.current } : {}),
            expectedTerminalId: terminalId,
          });
          if (!confirmedResumable) {
            sessionIdRef.current = null;
          }
        }
        setResolvedShell(msg.shell);
        setPid(typeof msg.pid === 'number' ? msg.pid : null);
        setErrorInfo(null);
        setExitInfo(null);
        lastOpenedDimsRef.current = { cols: msg.cols, rows: msg.rows };

        if (msg.replayMode === 'snapshot' && typeof msg.snapshotSeq === 'number') {
          pendingSnapshotSeqRef.current = msg.snapshotSeq;
          openedRef.current = false;
          statusRef.current = 'reconnecting';
          setStatus('reconnecting');
          armStartupTimer();
          return;
        }

        clearStartupTimer();
        pendingSnapshotSeqRef.current = null;
        needSnapshotRetryRef.current = false;
        if (msg.replayMode === 'none' && typeof msg.snapshotSeq === 'number') {
          lastSeqRef.current = Math.max(lastSeqRef.current, msg.snapshotSeq);
        }
        openedRef.current = true;
        statusRef.current = 'open';
        setStatus('open');
        armStabilityTimer();
        const latest = latestDimsRef.current;
        if (latest && (latest.cols !== msg.cols || latest.rows !== msg.rows)) {
          ws.sendMachineTerminalResize(terminalId, latest.cols, latest.rows);
        }
        return;
      }
      if (msg.type === MACHINE_TERMINAL_MSG.SNAPSHOT) {
        if (statusRef.current === 'error' || statusRef.current === 'exited') return;
        const decoded = decodeMachineTerminalBytes(msg.data);
        if (
          !snapshotBufRef.current
          || snapshotBufRef.current.seq !== msg.seq
          || snapshotBufRef.current.totalChunks !== msg.totalChunks
        ) {
          snapshotBufRef.current = {
            seq: msg.seq,
            totalChunks: msg.totalChunks,
            parts: Array.from({ length: msg.totalChunks }, () => null),
            received: 0,
          };
        }
        const buf = snapshotBufRef.current;
        if (msg.chunkIndex >= 0 && msg.chunkIndex < buf.totalChunks && buf.parts[msg.chunkIndex] === null) {
          buf.parts[msg.chunkIndex] = decoded;
          buf.received += 1;
        }
        if (buf.received === buf.totalChunks) {
          snapshotBufRef.current = null;
          let totalBytes = 0;
          for (const part of buf.parts) {
            if (part) totalBytes += part.byteLength;
          }
          const assembled = new Uint8Array(totalBytes);
          let offset = 0;
          for (const part of buf.parts) {
            if (!part) continue;
            assembled.set(part, offset);
            offset += part.byteLength;
          }
          lastSeqRef.current = Math.max(lastSeqRef.current, msg.seq);
          bufferedRawRef.current = { chunks: [], bytes: 0, gen };
          if (rawReplayListenersRef.current.listeners.size === 0) {
            bufferedReplayRef.current = { data: assembled, gen };
          } else {
            for (const listener of rawReplayListenersRef.current.listeners) {
              try {
                listener(assembled);
              } catch {
                // ignore xterm replay listener error
              }
            }
          }
          if (pendingSnapshotSeqRef.current === null || msg.seq >= pendingSnapshotSeqRef.current) {
            clearStartupTimer();
            pendingSnapshotSeqRef.current = null;
            needSnapshotRetryRef.current = false;
            openedRef.current = true;
            statusRef.current = 'open';
            setStatus('open');
            armStabilityTimer();
            const latest = latestDimsRef.current;
            const openedDims = lastOpenedDimsRef.current;
            if (latest && (!openedDims || latest.cols !== openedDims.cols || latest.rows !== openedDims.rows)) {
              ws.sendMachineTerminalResize(terminalId, latest.cols, latest.rows);
            }
          }
        }
        return;
      }
      if (msg.type === MACHINE_TERMINAL_MSG.OUTPUT) {
        if (statusRef.current === 'error' || statusRef.current === 'exited') return;
        if (typeof msg.seq === 'number' && msg.seq <= lastSeqRef.current) return;
        if (typeof msg.seq === 'number') {
          lastSeqRef.current = msg.seq;
        }
        const bytes = decodeMachineTerminalBytes(msg.data);
        if (bytes.byteLength === 0) return;
        if (rawListenersRef.current.listeners.size === 0) {
          if (bufferedRawRef.current.gen !== gen) {
            bufferedRawRef.current = { chunks: [], bytes: 0, gen };
          }
          if (bufferedRawRef.current.bytes + bytes.byteLength > MAX_PRESUB_OUTPUT_BYTES) {
            if (resumableRef.current) {
              bufferedRawRef.current = { chunks: [], bytes: 0, gen };
              maybeOpenOrAttach(true);
              return;
            }
            failGeneration(MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE, 'presub_overflow', 'output_overflow');
            return;
          }
          bufferedRawRef.current.chunks.push(bytes);
          bufferedRawRef.current.bytes += bytes.byteLength;
          return;
        }
        for (const listener of rawListenersRef.current.listeners) {
          try {
            listener(bytes);
          } catch {
            // ignore xterm write listener error
          }
        }
        return;
      }
      if (msg.type === MACHINE_TERMINAL_MSG.EXIT) {
        clearStabilityTimer();
        const exitedSessionId = sessionIdRef.current ?? initialClue?.sessionId ?? null;
        if (
          (resumableRef.current || (reattachCapable && !legacyOpenFallbackRef.current))
          && (liveSessionOpenedInGenRef.current || lastRequestWasAttachRef.current)
          && tryRecoverFromDeadSession(exitedSessionId)
        ) {
          return;
        }
        clearStartupTimer();
        clearReconnectRetry();
        attachInFlightRef.current = false;
        openedRef.current = false;
        sessionIdRef.current = null;
        clearMachineTerminalRecoveryClue({
          recoveryKey,
          serverId: machine.serverId,
          accountScope,
          shell,
          ...(exitedSessionId ? { expectedSessionId: exitedSessionId } : {}),
          expectedTerminalId: terminalId,
        });
        statusRef.current = 'exited';
        setStatus('exited');
        setExitInfo({
          exitCode: msg.exitCode,
          ...(msg.signal !== undefined ? { signal: msg.signal } : {}),
          ...(msg.reason ? { reason: msg.reason } : {}),
        });
        return;
      }
      if (msg.type === MACHINE_TERMINAL_MSG.ERROR) {
        attachInFlightRef.current = false;
        if (
          !openedOnceRef.current
          && openSentRef.current
          && resumableRequestedRef.current
          && !legacyOpenFallbackRef.current
          && msg.code === MACHINE_TERMINAL_ERROR.INVALID_REQUEST
        ) {
          legacyOpenFallbackRef.current = true;
          resumableRequestedRef.current = false;
          resumableRef.current = false;
          openSentRef.current = false;
          statusRef.current = 'connecting';
          setStatus('connecting');
          maybeOpenOrAttach();
          armStartupTimer();
          return;
        }
        if (
          (resumableRef.current || (resumableRequestedRef.current && openSentRef.current))
          && (openedOnceRef.current || openSentRef.current)
          && (
            msg.code === MACHINE_TERMINAL_ERROR.TARGET_OFFLINE
            || msg.code === MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED
            || msg.code === MACHINE_TERMINAL_ERROR.BUSY
            || msg.code === MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE
          )
        ) {
          if (msg.code === MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE || pendingSnapshotSeqRef.current !== null) {
            needSnapshotRetryRef.current = true;
            pendingSnapshotSeqRef.current = null;
            snapshotBufRef.current = null;
          }
          clearStartupTimer();
          clearStabilityTimer();
          openedRef.current = false;
          statusRef.current = 'reconnecting';
          setStatus('reconnecting');
          scheduleReconnectRetry();
          return;
        }
        if (
          msg.code === MACHINE_TERMINAL_ERROR.NOT_FOUND
          && (lastRequestWasAttachRef.current || Boolean(initialClue) || Boolean(sessionIdRef.current))
        ) {
          const failedSessionId = sessionIdRef.current ?? initialClue?.sessionId ?? null;
          if (tryRecoverFromDeadSession(failedSessionId)) {
            return;
          }
        }
        failGeneration(msg.code, msg.message);
      }
    });

    const unsubSocket = ws.onSessionMessage('*', (msg) => {
      if (gen !== activeGenRef.current || closedManuallyRef.current) return;
      if (msg.type === 'session.event') {
        if (msg.event === 'connected') {
          setWsConnected(true);
          reconnectAttempt = 0;
          flushPendingCloses();
          if (
            statusRef.current === 'connecting'
            || statusRef.current === 'reconnecting'
            || ((resumableRef.current || resumableRequestedRef.current) && (openedOnceRef.current || openSentRef.current) && statusRef.current === 'opening')
          ) {
            maybeOpenOrAttach();
            armStartupTimer();
          }
        } else if (msg.event === 'connect_error') {
          setWsConnected(false);
          if (
            (statusRef.current === 'connecting' || statusRef.current === 'opening' || statusRef.current === 'reconnecting')
            && (msg.reason === 'ws_auth_401' || msg.reason === 'ws_auth_403')
          ) {
            failGeneration(MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN, msg.reason);
          }
        } else if (msg.event === 'disconnected') {
          setWsConnected(false);
          attachInFlightRef.current = false;
          if (pendingSnapshotSeqRef.current !== null) {
            needSnapshotRetryRef.current = true;
            pendingSnapshotSeqRef.current = null;
            snapshotBufRef.current = null;
          }
          if (statusRef.current === 'open' || statusRef.current === 'opening' || statusRef.current === 'reconnecting') {
            clearStartupTimer();
            clearReconnectRetry();
            clearStabilityTimer();
            openedRef.current = false;
            if (resumableRef.current || (resumableRequestedRef.current && openSentRef.current)) {
              statusRef.current = 'reconnecting';
              setStatus('reconnecting');
            } else {
              statusRef.current = 'exited';
              setStatus('exited');
              setExitInfo({ exitCode: null, reason: msg.reason ?? 'connection_lost' });
            }
          }
        }
      } else if (msg.type === 'daemon.disconnected') {
        attachInFlightRef.current = false;
        if (pendingSnapshotSeqRef.current !== null) {
          needSnapshotRetryRef.current = true;
          pendingSnapshotSeqRef.current = null;
          snapshotBufRef.current = null;
        }
        if (statusRef.current === 'open' || statusRef.current === 'opening' || statusRef.current === 'reconnecting') {
          if (resumableRef.current || (resumableRequestedRef.current && openSentRef.current)) {
            clearStartupTimer();
            clearReconnectRetry();
            clearStabilityTimer();
            openedRef.current = false;
            statusRef.current = 'reconnecting';
            setStatus('reconnecting');
          } else {
            failGeneration(MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED);
          }
        }
      } else if (msg.type === 'daemon.reconnected') {
        if (
          (resumableRef.current || (resumableRequestedRef.current && openSentRef.current))
          && ws.connected
          && (
            statusRef.current === 'reconnecting'
            || (statusRef.current === 'connecting' && openedOnceRef.current)
          )
        ) {
          reconnectAttempt = 0;
          clearReconnectRetry();
          maybeOpenOrAttach();
          armStartupTimer();
        }
      }
    });

    const fallbackOpenTimer = setTimeout(() => {
      if (gen !== activeGenRef.current) return;
      if (!openSentRef.current && statusRef.current === 'connecting') {
        maybeOpenOrAttach();
      }
    }, 500);

    const handlePageHide = (event?: Event) => {
      if (gen !== activeGenRef.current) return;
      const persisted = Boolean((event as PageTransitionEvent | undefined)?.persisted);
      const isResumableSession = resumableRef.current || (reattachCapable && !legacyOpenFallbackRef.current);
      if (isResumableSession) {
        unloadingRef.current = true;
        return;
      }
      if (persisted) return;
      unloadingRef.current = true;
      closedManuallyRef.current = true;
      ws.closeMachineTerminal(terminalId, 'window_closed');
    };
    const handlePageShow = () => {
      if (gen !== activeGenRef.current) return;
      unloadingRef.current = false;
      if (resumableRef.current && statusRef.current === 'reconnecting' && ws.connected) {
        maybeOpenOrAttach();
        armStartupTimer();
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    ws.connect();
    flushPendingCloses();
    if (ws.connected && latestDimsRef.current) {
      maybeOpenOrAttach();
    }

    return () => {
      clearStartupTimer();
      clearReconnectRetry();
      clearStabilityTimer();
      clearTimeout(fallbackOpenTimer);
      triggerAttachRef.current = null;
      resetSessionActionRef.current = null;
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      closedManuallyRef.current = true;
      openedRef.current = false;
      bufferedRawRef.current = { chunks: [], bytes: 0, gen };
      bufferedReplayRef.current = { data: null, gen };
      unsubEvents();
      unsubSocket();
      if (activeSessionRef.current?.terminalId === terminalId && activeSessionRef.current?.ws === ws) {
        activeSessionRef.current = null;
      }
      const wasExplicitReset = explicitResetCleanupRef.current;
      const wasStaleFallback = staleFallbackCleanupRef.current;
      explicitResetCleanupRef.current = false;
      staleFallbackCleanupRef.current = false;
      const shouldDetachAndKeep =
        reattachCapable
        && !legacyOpenFallbackRef.current
        && !wasExplicitReset
        && !wasStaleFallback;

      let handedOffClose = false;
      if (!unloadingRef.current) {
        if (!wasExplicitReset && !wasStaleFallback && !shouldDetachAndKeep) {
          const expectedSessionId = sessionIdRef.current ?? initialClue?.sessionId ?? undefined;
          clearMachineTerminalRecoveryClue({
            recoveryKey,
            serverId: machine.serverId,
            accountScope,
            shell,
            ...(expectedSessionId ? { expectedSessionId } : {}),
            expectedTerminalId: terminalId,
          });
          sendOrPersistClose('panel_closed');
        }
        if (readPendingMachineTerminalCloses({ serverId: machine.serverId, accountScope }).length > 0) {
          handedOffClose = handoffWsForPendingMachineTerminalCloses({
            ws,
            serverId: machine.serverId,
            accountScope,
            authUserId: authUserId ?? null,
          });
        }
      }
      if (!handedOffClose) {
        ws.disconnect();
      }
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, [accountScope, authUserId, initialClue, machine.accountUserId, machine.serverId, reattachCapable, recoveryKey, shell, generation, terminalId, wsFactory, maybeOpenOrAttach]);

  // Refit xterm when switching back to an active tab or toggling the mobile virtual keyboard
  const readOnly = status !== 'open';
  const showMobileKeyboard = isMobile && mobileKeyboardOpen && !readOnly;
  const compactChromeActive = showMobileKeyboard && Boolean(compactMobileChrome);
  const targetPlatform = resolveRemoteDesktopTargetPlatform(machine.os);

  useEffect(() => {
    if (!isMobile || status === 'exited' || status === 'error' || !wsConnected) {
      setMobileKeyboardOpen(false);
    }
  }, [isMobile, status, wsConnected]);

  useLayoutEffect(() => {
    if (!showMobileKeyboard) {
      setMobileKeyboardMaxHeight(null);
      setStandaloneCompactKeyboard(false);
      return;
    }
    const computeBudget = () => {
      const sessionEl = sessionRootRef.current;
      if (!sessionEl || sessionEl.clientHeight <= 0) {
        setMobileKeyboardMaxHeight(null);
        setStandaloneCompactKeyboard(false);
        return;
      }
      if (standalone) {
        const standaloneEl = sessionEl.closest('.machine-terminal-standalone');
        const measuredStandaloneHeight = standaloneEl instanceof HTMLElement && standaloneEl.clientHeight > 0
          ? standaloneEl.clientHeight
          : sessionEl.clientHeight;
        setStandaloneCompactKeyboard(
          measuredStandaloneHeight > 0 && measuredStandaloneHeight < COMPACT_MOBILE_KEYBOARD_CONTAINER_HEIGHT_PX,
        );
      }
      let reservedHeight = 0;
      for (const child of Array.from(sessionEl.children)) {
        if (!(child instanceof HTMLElement)) continue;
        if (
          child.classList.contains('machine-terminal-viewport')
          || child.classList.contains('machine-terminal-mobile-keyboard')
        ) {
          continue;
        }
        reservedHeight += child.offsetHeight;
      }
      const viewportHeight = window.visualViewport?.height || window.innerHeight || sessionEl.clientHeight;
      const nextMaxHeight = computeMobileKeyboardMaxHeight(sessionEl.clientHeight, reservedHeight, viewportHeight);
      setMobileKeyboardMaxHeight((prev) => (prev === nextMaxHeight ? prev : nextMaxHeight));
    };

    computeBudget();
    return observeContainerResize(sessionRootRef.current, computeBudget);
  }, [isActive, showMobileKeyboard, compactChromeActive, standalone, standaloneCompactKeyboard]);

  useEffect(() => {
    if (!isActive) return;
    const raf = requestAnimationFrame(() => {
      fitTerminalRef.current?.();
      if (!isMobile) {
        focusTerminalRef.current?.();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [isActive, isMobile, showMobileKeyboard, mobileKeyboardMaxHeight, compactChromeActive, standaloneCompactKeyboard]);

  const transport = useMemo<TerminalTransport>(() => {
    const isRenderCurrent = () => currentTerminalIdRef.current === terminalId;
    const isActiveSession = () => {
      const active = activeSessionRef.current;
      return Boolean(active && active.terminalId === terminalId && active.ws === wsRef.current);
    };
    return {
      sendInput: (data: string) => {
        if (!isActiveSession() || statusRef.current !== 'open' || closedManuallyRef.current) return;
        activeSessionRef.current!.ws.sendMachineTerminalInput(terminalId, data);
      },
      sendResize: (cols: number, rows: number) => {
        if (!isRenderCurrent()) return;
        const clamped = clampMachineTerminalDims(cols, rows);
        latestDimsRef.current = clamped;
        if (!isActiveSession() || !openedRef.current || statusRef.current !== 'open') return;
        activeSessionRef.current!.ws.sendMachineTerminalResize(terminalId, clamped.cols, clamped.rows);
      },
      onRawOutput: (handler) => {
        if (!isRenderCurrent()) return () => {};
        if (rawListenersRef.current.terminalId !== terminalId) {
          rawListenersRef.current = { terminalId, listeners: new Set() };
        }
        const bucket = rawListenersRef.current.listeners;
        bucket.add(handler);
        if (bufferedRawRef.current.gen === activeGenRef.current && bufferedRawRef.current.chunks.length > 0) {
          const queued = bufferedRawRef.current.chunks.splice(0, bufferedRawRef.current.chunks.length);
          bufferedRawRef.current.bytes = 0;
          for (const chunk of queued) {
            try {
              handler(chunk);
            } catch {
              // ignore
            }
          }
        }
        return () => {
          bucket.delete(handler);
        };
      },
      onRawReplay: (handler) => {
        if (!isRenderCurrent()) return () => {};
        if (rawReplayListenersRef.current.terminalId !== terminalId) {
          rawReplayListenersRef.current = { terminalId, listeners: new Set() };
        }
        const bucket = rawReplayListenersRef.current.listeners;
        bucket.add(handler);
        if (bufferedReplayRef.current.gen === activeGenRef.current && bufferedReplayRef.current.data) {
          const pending = bufferedReplayRef.current.data;
          bufferedReplayRef.current.data = null;
          try {
            handler(pending);
          } catch {
            // ignore
          }
        }
        return () => {
          bucket.delete(handler);
        };
      },
      ...(reattachCapable
        ? {
            requestSnapshot: () => {
              if (!isActiveSession() || !isActiveRef.current || closedManuallyRef.current) return;
              if (statusRef.current === 'open') {
                triggerAttachRef.current?.(true);
              }
            },
          }
        : {}),
      onReady: ({ cols, rows }) => {
        if (!isRenderCurrent()) return;
        latestDimsRef.current = clampMachineTerminalDims(cols, rows);
        if (!isActiveSession()) return;
        maybeOpenOrAttach();
      },
      onStreamTruncated: (reason: string) => {
        if (!isActiveSession()) return;
        if (closedManuallyRef.current || statusRef.current === 'exited' || statusRef.current === 'error') return;
        if (resumableRef.current) {
          triggerAttachRef.current?.(true);
          return;
        }
        closedManuallyRef.current = true;
        openedRef.current = false;
        statusRef.current = 'error';
        activeSessionRef.current!.ws.closeMachineTerminal(terminalId, reason);
        setStatus('error');
        setErrorInfo({ code: MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE, message: reason });
      },
    };
  }, [reattachCapable, terminalId, maybeOpenOrAttach]);

  const handleReconnect = useCallback(() => {
    recoveryGuardRef.current = { key: shellKey, openTried: false, retriedSessions: new Set() };
    const isResumableInFlight = resumableRef.current || (resumableRequestedRef.current && openSentRef.current);
    if (
      isResumableInFlight
      && (
        statusRef.current === 'reconnecting'
        || statusRef.current === 'opening'
        || (statusRef.current === 'connecting' && resumableRef.current)
      )
    ) {
      if (wsRef.current?.connected) {
        if (statusRef.current === 'opening') {
          statusRef.current = 'reconnecting';
          setStatus('reconnecting');
        }
        triggerAttachRef.current?.(false);
      } else {
        wsRef.current?.connect();
      }
      return;
    }
    if (
      (statusRef.current === 'connecting' || statusRef.current === 'opening')
      && reattachCapable
      && !legacyOpenFallbackRef.current
    ) {
      resetSessionActionRef.current?.();
      return;
    }
    clearMachineTerminalRecoveryClue({
      recoveryKey,
      serverId: machine.serverId,
      accountScope,
      shell,
    });
    skipClueForKeyRef.current = { key: shellKey, generation: generation + 1 };
    statusRef.current = 'connecting';
    setGeneration((g) => g + 1);
  }, [accountScope, generation, machine.serverId, reattachCapable, recoveryKey, shell, shellKey]);

  const handleResetSession = useCallback(() => {
    resetSessionActionRef.current?.();
  }, []);

  const sendTerminalInput = useCallback((seq: string, focusTerminal = false) => {
    const active = activeSessionRef.current;
    if (!active || active.terminalId !== terminalId || statusRef.current !== 'open' || closedManuallyRef.current) return;
    active.ws.sendMachineTerminalInput(terminalId, seq);
    if (focusTerminal && !isMobile && !mobileKeyboardOpenRef.current) {
      focusTerminalRef.current?.();
    }
  }, [isMobile, terminalId]);

  const handleSendQuickKey = useCallback((seq: string) => {
    sendTerminalInput(seq, true);
  }, [sendTerminalInput]);

  const handlePasteQuick = useCallback(async () => {
    const active = activeSessionRef.current;
    if (!active || active.terminalId !== terminalId || statusRef.current !== 'open' || closedManuallyRef.current) return;
    const boundWs = active.ws;
    try {
      const text = await navigator.clipboard.readText();
      if (
        text
        && activeSessionRef.current?.terminalId === terminalId
        && activeSessionRef.current?.ws === boundWs
        && statusRef.current === 'open'
        && !closedManuallyRef.current
      ) {
        boundWs.sendMachineTerminalInput(terminalId, text);
      }
    } catch {
      // Clipboard API unavailable or permission denied
    }
    if (activeSessionRef.current?.terminalId === terminalId && !isMobile && !mobileKeyboardOpenRef.current) {
      focusTerminalRef.current?.();
    }
  }, [isMobile, terminalId]);

  const handleOpenMobileKeyboard = useCallback(() => {
    if (statusRef.current !== 'open') return;
    const activeEl = document.activeElement;
    const viewportEl = sessionRootRef.current?.querySelector('.machine-terminal-viewport');
    if (activeEl instanceof HTMLElement && viewportEl?.contains(activeEl)) {
      activeEl.blur();
    }
    setMobileKeyboardOpen(true);
  }, []);

  const handleToggleMobileKeyboard = useCallback(() => {
    if (statusRef.current !== 'open') return;
    setMobileKeyboardOpen((open) => {
      const next = !open;
      if (next) {
        const activeEl = document.activeElement;
        const viewportEl = sessionRootRef.current?.querySelector('.machine-terminal-viewport');
        if (activeEl instanceof HTMLElement && viewportEl?.contains(activeEl)) {
          activeEl.blur();
        }
      }
      return next;
    });
  }, []);

  const statusText = useMemo(() => {
    if (status === 'connecting') return t('machine_terminal.status_connecting', { defaultValue: 'Connecting…' });
    if (status === 'opening') return t('machine_terminal.status_opening', { defaultValue: 'Starting shell…' });
    if (status === 'reconnecting') return t('machine_terminal.status_reconnecting', { defaultValue: 'Reconnecting…' });
    if (status === 'open') {
      const shellPart = resolvedShell ?? shell;
      return pid
        ? `${shellPart} · PID ${pid}`
        : shellPart;
    }
    if (status === 'exited') {
      if (exitInfo?.exitCode !== null && exitInfo?.exitCode !== undefined) {
        return t('machine_terminal.status_exited_code', {
          defaultValue: 'Exited ({{code}})',
          code: exitInfo.exitCode,
        });
      }
      return t('machine_terminal.status_exited', { defaultValue: 'Session ended' });
    }
    return t('machine_terminal.status_error', { defaultValue: 'Error' });
  }, [status, resolvedShell, shell, pid, exitInfo, t]);

  useEffect(() => {
    if (!isActive || !onMobileKeyboardControlChange) return;
    onMobileKeyboardControlChange({
      keyboardOpen: showMobileKeyboard,
      readOnly,
      paste: () => { void handlePasteQuick(); },
      toggleKeyboard: handleToggleMobileKeyboard,
    });
  }, [isActive, showMobileKeyboard, readOnly, handlePasteQuick, handleToggleMobileKeyboard, onMobileKeyboardControlChange]);

  const handleShellSelect = (e: Event) => {
    const next = ((e.currentTarget as HTMLSelectElement).value || 'default') as MachineTerminalShell;
    if (next !== shell) onShellChange(next);
  };

  return (
    <div
      ref={sessionRootRef}
      class={`machine-terminal-session${standaloneCompactKeyboard ? ' is-standalone-compact-keyboard' : ''}`}
      style={{ display: isActive ? 'flex' : 'none' }}
      data-testid={`machine-terminal-session-${machine.serverId}`}
    >
      <div class="machine-terminal-toolbar">
        <div class="machine-terminal-toolbar-left">
          <span
            class={`machine-terminal-status-pill is-${status}`}
            data-testid="machine-terminal-status"
          >
            <span class="machine-terminal-status-dot" />
            <span>{statusText}</span>
          </span>
        </div>
        <div class="machine-terminal-toolbar-actions">
          <label class="machine-terminal-shell-wrap">
            <span class="machine-terminal-shell-label">
              {t('machine_terminal.shell_label', { defaultValue: 'Shell' })}
            </span>
            <select
              class="machine-terminal-shell-select"
              data-testid="machine-terminal-shell-select"
              aria-label={t('machine_terminal.shell_label', { defaultValue: 'Shell' })}
              value={shell}
              onInput={handleShellSelect}
              onChange={handleShellSelect}
            >
              {MACHINE_TERMINAL_SHELLS.map((sh) => (
                <option key={sh} value={sh}>
                  {sh === 'default'
                    ? t('machine_terminal.shell_default', { defaultValue: 'Default' })
                    : sh}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            class="machine-terminal-tool-btn"
            data-testid="machine-terminal-reconnect-btn"
            onClick={handleReconnect}
            title={t('machine_terminal.reconnect', { defaultValue: 'Reconnect' })}
          >
            {t('machine_terminal.reconnect', { defaultValue: 'Reconnect' })}
          </button>
          <button
            type="button"
            class="machine-terminal-tool-btn"
            data-testid="machine-terminal-reset-btn"
            onClick={handleResetSession}
            title={t('machine_terminal.new_session_title', { defaultValue: 'Close current terminal session and start a new one' })}
          >
            {t('machine_terminal.new_session', { defaultValue: 'New session' })}
          </button>
          {!isMobile && !standalone && (
            <button
              type="button"
              class="machine-terminal-tool-btn"
              data-testid="machine-terminal-popout-btn"
              onClick={() => {
                const opened = openMachineTerminalWindow(machine.serverId, {
                  shell,
                  accountUserId: machine.accountUserId ?? null,
                });
                if (opened) {
                  onPopOut?.();
                }
              }}
              title={t('machine_terminal.open_window', { defaultValue: 'Open in window' })}
              aria-label={t('machine_terminal.open_window', { defaultValue: 'Open in window' })}
            >
              ↗
            </button>
          )}
        </div>
      </div>

      {(status === 'exited' || status === 'error') && (
        <div
          class={`machine-terminal-banner is-${status}`}
          data-testid="machine-terminal-banner"
        >
          <span class="machine-terminal-banner-text">
            {status === 'error' && errorInfo
              ? formatErrorText(errorInfo.code, errorInfo.message, t)
              : exitInfo?.exitCode !== null && exitInfo?.exitCode !== undefined
                ? t('machine_terminal.exited_banner_code', {
                    defaultValue: 'Process exited with code {{code}}.',
                    code: exitInfo.exitCode,
                  })
                : t('machine_terminal.exited_banner', {
                    defaultValue: 'Interactive terminal session ended.',
                  })}
          </span>
          <button
            type="button"
            class="machine-terminal-banner-btn"
            onClick={handleReconnect}
          >
            {t('machine_terminal.reconnect', { defaultValue: 'Reconnect' })}
          </button>
        </div>
      )}

      <div class="machine-terminal-viewport">
        <TerminalView
          key={terminalId}
          sessionName={`machine:${machine.serverId}:${terminalId}`}
          ws={null}
          connected={wsConnected}
          transport={transport}
          active={true}
          autoFocus={!isMobile && isActive}
          mobileInput={false}
          desktopPasteShortcut={!isMobile && !readOnly}
          onMobileTap={isMobile && !readOnly && !showMobileKeyboard ? handleOpenMobileKeyboard : undefined}
          readOnly={readOnly}
          onFocusFn={(fn) => { focusTerminalRef.current = fn; }}
          onFitFn={(fn) => { fitTerminalRef.current = fn; }}
        />
      </div>

      {isMobile && !compactChromeActive && (
        <div class="machine-terminal-quick-keys" data-testid="machine-terminal-quick-keys">
          <div class="machine-terminal-quick-actions">
            <MachineTerminalMobileActionButtons
              readOnly={readOnly}
              keyboardOpen={showMobileKeyboard}
              compact={standaloneCompactKeyboard}
              onPaste={() => { void handlePasteQuick(); }}
              onToggleKeyboard={handleToggleMobileKeyboard}
              pasteLabel={t('machine_terminal.paste', { defaultValue: 'Paste' })}
              keyboardLabel={t('machine_terminal.focus_keyboard', { defaultValue: 'Keyboard' })}
            />
          </div>
          {!readOnly && !showMobileKeyboard && (
            <div class="machine-terminal-quick-keys-scroll">
              {MOBILE_QUICK_KEYS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  class="machine-terminal-quick-btn"
                  disabled={readOnly}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey(item.seq)}
                >
                  {item.labelKey ? t(item.labelKey, { defaultValue: item.fallbackLabel }) : item.fallbackLabel}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {showMobileKeyboard && (
        <MobileComputerKeyboard
          key={`${machine.serverId}:${terminalId}`}
          className="machine-terminal-mobile-keyboard"
          style={mobileKeyboardMaxHeight !== null ? { maxHeight: `${mobileKeyboardMaxHeight}px` } : undefined}
          inputEnabled={!readOnly && wsConnected}
          targetPlatform={targetPlatform}
          onClose={() => setMobileKeyboardOpen(false)}
          voiceAvailable={false}
          onImeText={(text) => sendTerminalInput(text)}
          onImeEditingKey={(editingKey) => {
            const seq = encodeImeEditingKeyToTerminalInput(editingKey);
            if (seq) sendTerminalInput(seq);
          }}
          onKeyPress={(spec, heldModifiers, capitals) => {
            const seq = encodeRemoteDesktopKeyToTerminalInput(spec, heldModifiers, capitals);
            if (seq) sendTerminalInput(seq);
          }}
        />
      )}
    </div>
  );
}

export interface MachineTerminalPanelProps {
  tabs: MachineTerminalTab[];
  activeTabId: string | null;
  authUserId?: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onChangeShell: (tabId: string, shell: MachineTerminalShell) => void;
  onClosePanel: () => void;
  minimized?: boolean;
  onMinimize?: () => void;
  onRestore?: () => void;
  onSelectMachine?: (machine: MachineListItem) => void;
  zIndex?: number;
  dockZIndex?: number;
  onFocus?: () => void;
  wsFactory?: (machine: MachineListItem) => WsClient;
}

export function MachineTerminalPanel({
  tabs,
  activeTabId,
  authUserId,
  onSelectTab,
  onCloseTab,
  onChangeShell,
  onClosePanel,
  minimized = false,
  onMinimize,
  onRestore,
  onSelectMachine,
  zIndex = 5110,
  dockZIndex,
  onFocus,
  wsFactory,
}: MachineTerminalPanelProps) {
  const { t } = useTranslation();
  const [isMobile, setIsMobile] = useState(() => isMobileDevice());
  const minimizeOriginRef = useRef<RemoteDesktopMinimizeOrigin | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const shellRootRef = useRef<HTMLDivElement>(null);
  const [shellAvailableHeight, setShellAvailableHeight] = useState(0);
  const [activeTabControl, setActiveTabControl] = useState<{
    tabId: string;
    keyboardOpen: boolean;
    readOnly: boolean;
  } | null>(null);
  const activeMobileActionsRef = useRef<{ paste: () => void; toggleKeyboard: () => void } | null>(null);

  useEffect(() => subscribeDeviceLayoutChange(() => {
    setIsMobile(isMobileDevice());
  }), []);

  useEffect(() => {
    if (tabs.length === 0 || !onSelectMachine) {
      setPickerOpen(false);
    }
  }, [tabs.length, onSelectMachine]);

  useLayoutEffect(() => {
    if (!isMobile || tabs.length === 0) {
      setShellAvailableHeight(0);
      return;
    }
    const measure = () => {
      const next = shellRootRef.current?.clientHeight ?? 0;
      setShellAvailableHeight((prev) => (prev === next ? prev : next));
    };
    measure();
    return observeContainerResize(shellRootRef.current, measure);
  }, [isMobile, tabs.length]);

  if (tabs.length === 0) return null;

  const activeTab = tabs.find((tab) => tab.tabId === activeTabId) ?? tabs[0]!;
  const activeControlForTab = activeTabControl?.tabId === activeTab.tabId ? activeTabControl : null;
  const isCompactMobileKeyboard = isMobile
    && Boolean(activeControlForTab?.keyboardOpen && !activeControlForTab.readOnly)
    && shellAvailableHeight > 0
    && shellAvailableHeight < COMPACT_MOBILE_KEYBOARD_CONTAINER_HEIGHT_PX;
  const panelTitle = tabs.length === 1
    ? `${activeTab.machine.displayName} — ${t('machine_terminal.title', { defaultValue: 'Terminal' })}`
    : `${t('machine_terminal.title', { defaultValue: 'Terminal' })} (${tabs.length})`;
  const showTabbar = tabs.length > 1 || isMobile || Boolean(onSelectMachine);

  const body = (
    <div
      ref={shellRootRef}
      class={`machine-terminal-shell-root${isCompactMobileKeyboard ? ' is-mobile-keyboard-compact' : ''}`}
    >
      {showTabbar && (
        <div class="machine-terminal-tabbar" data-testid="machine-terminal-tabbar">
          <div class="machine-terminal-tabs">
            {tabs.map((tab) => {
              const selected = tab.tabId === activeTab.tabId;
              return (
                <div
                  key={tab.tabId}
                  class={`machine-terminal-tab${selected ? ' is-active' : ''}`}
                  data-testid={`machine-terminal-tab-${tab.machine.serverId}`}
                >
                  <button
                    type="button"
                    class="machine-terminal-tab-btn"
                    onClick={() => onSelectTab(tab.tabId)}
                    title={tab.machine.displayName}
                  >
                    <span class={`machine-terminal-node-dot${tab.machine.online ? ' is-online' : ''}`} />
                    <span class="machine-terminal-tab-name">{tab.machine.displayName}</span>
                  </button>
                  <button
                    type="button"
                    class="machine-terminal-tab-close"
                    onClick={() => onCloseTab(tab.tabId)}
                    aria-label={t('common.close', { defaultValue: 'Close' })}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          {onSelectMachine && (
            <button
              ref={addButtonRef}
              type="button"
              class="machine-terminal-tab-add"
              data-testid="machine-terminal-add"
              aria-haspopup="menu"
              aria-expanded={pickerOpen}
              aria-label={t('machine_terminal.add_tab', { defaultValue: 'Open terminal on another node' })}
              title={t('machine_terminal.add_tab', { defaultValue: 'Open terminal on another node' })}
              onClick={() => setPickerOpen((open) => !open)}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 4v12M4 10h12" />
              </svg>
            </button>
          )}
          {isCompactMobileKeyboard && (
            <div class="machine-terminal-compact-actions" data-testid="machine-terminal-compact-actions">
              <MachineTerminalMobileActionButtons
                readOnly={Boolean(activeControlForTab?.readOnly)}
                keyboardOpen={true}
                compact={true}
                onPaste={() => activeMobileActionsRef.current?.paste()}
                onToggleKeyboard={() => activeMobileActionsRef.current?.toggleKeyboard()}
                pasteLabel={t('machine_terminal.paste', { defaultValue: 'Paste' })}
                keyboardLabel={t('machine_terminal.focus_keyboard', { defaultValue: 'Keyboard' })}
              />
            </div>
          )}
          {isMobile && (
            <button
              type="button"
              class="machine-terminal-mobile-close"
              data-testid="machine-terminal-mobile-close"
              onClick={onClosePanel}
              aria-label={t('common.close', { defaultValue: 'Close' })}
            >
              ×
            </button>
          )}
        </div>
      )}

      {onSelectMachine && (
        <ControlledNodeMachineMenu
          anchorRef={addButtonRef}
          open={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onSelect={(machine) => {
            setPickerOpen(false);
            onSelectMachine(machine);
          }}
          isSelectable={canOpenMachineTerminal}
          disabledReason={(machine) => resolveMachineTerminalDisabledReason(machine, t)}
          onOpenInWindow={!isMobile && !isNative()
            ? (machine) => {
                setPickerOpen(false);
                openMachineTerminalWindow(machine.serverId, { accountUserId: machine.accountUserId ?? null });
              }
            : undefined}
          label={t('controlled_nodes.machines_title', { defaultValue: 'Controlled Nodes' })}
        />
      )}

      <div class="machine-terminal-body">
        {tabs.map((tab) => (
          <MachineTerminalSession
            key={tab.tabId}
            machine={tab.machine}
            shell={tab.shell}
            isActive={tab.tabId === activeTab.tabId}
            isMobile={isMobile}
            compactMobileChrome={isCompactMobileKeyboard && tab.tabId === activeTab.tabId}
            recoveryKey={tab.tabId}
            authUserId={authUserId}
            wsFactory={wsFactory}
            onShellChange={(shell) => onChangeShell(tab.tabId, shell)}
            onPopOut={() => onCloseTab(tab.tabId)}
            onMobileKeyboardControlChange={(state) => {
              activeMobileActionsRef.current = {
                paste: state.paste,
                toggleKeyboard: state.toggleKeyboard,
              };
              setActiveTabControl((prev) => (
                prev?.tabId === tab.tabId
                && prev.keyboardOpen === state.keyboardOpen
                && prev.readOnly === state.readOnly
                  ? prev
                  : { tabId: tab.tabId, keyboardOpen: state.keyboardOpen, readOnly: state.readOnly }
              ));
            }}
          />
        ))}
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <div
        class="machine-terminal-mobile-overlay"
        style={{ zIndex: resolveMobileFloatingPanelZIndex(Math.max(zIndex, 6530)) }}
        data-testid="machine-terminal-mobile-overlay"
      >
        {body}
      </div>
    );
  }

  return (
    <>
      <div
        class="machine-terminal-floating-shell"
        hidden={minimized}
        aria-hidden={minimized ? 'true' : undefined}
        inert={minimized || undefined}
        style={minimized ? { display: 'none' } : undefined}
      >
        <FloatingPanel
          id="machine-terminal"
          title={panelTitle}
          onMinimize={onMinimize
            ? (event) => {
                rememberMinimizeOrigin(minimizeOriginRef, event.currentTarget as Element | null);
                onMinimize();
              }
            : undefined}
          onClose={onClosePanel}
          defaultW={920}
          defaultH={620}
          minW={460}
          minH={320}
          zIndex={zIndex}
          onFocus={onFocus}
          enableMaximize
        >
          {body}
        </FloatingPanel>
      </div>
      {minimized && (
        <RemoteDesktopMinimizedDock
          originRef={minimizeOriginRef}
          zIndex={dockZIndex}
          onRestore={() => {
            onRestore?.();
            onFocus?.();
          }}
          label={`${t('machine_terminal.title', { defaultValue: 'Terminal' })} · ${tabs.length}`}
          ariaLabel={t('machine_terminal.restore', {
            count: tabs.length,
            defaultValue: 'Restore terminal ({{count}})',
          })}
        />
      )}
    </>
  );
}
