import type { WsClient } from './ws-client.js';
import type { TerminalTransport } from './components/TerminalView.js';

/** Build a direct raw-PTY `TerminalTransport` backed by a daemon WebSocket session. */
export function createWsTerminalTransport(
  ws: WsClient,
  sessionName: string,
  onStreamTruncated?: (reason: string) => void,
): TerminalTransport {
  return {
    sendInput: (data) => { ws.sendInput(sessionName, data); },
    sendResize: (cols, rows) => { ws.sendResize(sessionName, cols, rows); },
    onRawOutput: (handler) => ws.onTerminalRaw(sessionName, handler),
    onRawReplay: (handler) => ws.onTerminalRawReplay?.(sessionName, handler) ?? (() => {}),
    requestSnapshot: () => { ws.sendSnapshotRequest(sessionName); },
    ...(onStreamTruncated ? { onStreamTruncated } : {}),
  };
}
