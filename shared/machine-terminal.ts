/**
 * Versioned wire protocol, limits, and schema validation for controlled-node
 * interactive PTY terminal sessions (`machine.terminal.*`).
 */

export const MACHINE_TERMINAL_CAPABILITY = 'machine.terminal.v1' as const;
export const MACHINE_TERMINAL_REATTACH_CAPABILITY = 'machine.terminal.reattach.v1' as const;

export const MACHINE_TERMINAL_PROTOCOL_NAMESPACE = 'machine.terminal' as const;

export const MACHINE_TERMINAL_MSG = {
  OPEN: 'machine.terminal.open',
  ATTACH: 'machine.terminal.attach',
  DETACH: 'machine.terminal.detach',
  OPENED: 'machine.terminal.opened',
  INPUT: 'machine.terminal.input',
  RESIZE: 'machine.terminal.resize',
  CLOSE: 'machine.terminal.close',
  OUTPUT: 'machine.terminal.output',
  SNAPSHOT: 'machine.terminal.snapshot',
  SYNC: 'machine.terminal.sync',
  EXIT: 'machine.terminal.exit',
  ERROR: 'machine.terminal.error',
} as const;

export type MachineTerminalMessageType =
  typeof MACHINE_TERMINAL_MSG[keyof typeof MACHINE_TERMINAL_MSG];

export const MACHINE_TERMINAL_BROWSER_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  MACHINE_TERMINAL_MSG.OPEN,
  MACHINE_TERMINAL_MSG.ATTACH,
  MACHINE_TERMINAL_MSG.INPUT,
  MACHINE_TERMINAL_MSG.RESIZE,
  MACHINE_TERMINAL_MSG.CLOSE,
]);

export const MACHINE_TERMINAL_DAEMON_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  MACHINE_TERMINAL_MSG.OPENED,
  MACHINE_TERMINAL_MSG.OUTPUT,
  MACHINE_TERMINAL_MSG.SNAPSHOT,
  MACHINE_TERMINAL_MSG.SYNC,
  MACHINE_TERMINAL_MSG.EXIT,
  MACHINE_TERMINAL_MSG.ERROR,
]);

export const MACHINE_TERMINAL_SHELLS = [
  'default',
  'bash',
  'sh',
  'zsh',
  'powershell',
  'cmd',
] as const;

export type MachineTerminalShell = typeof MACHINE_TERMINAL_SHELLS[number];

const VALID_SHELLS: ReadonlySet<string> = new Set(MACHINE_TERMINAL_SHELLS);

export const MACHINE_TERMINAL_LIMITS = {
  MIN_COLS: 1,
  MAX_COLS: 500,
  MIN_ROWS: 1,
  MAX_ROWS: 200,
  MAX_INPUT_BYTES: 16_384,
  MAX_INPUT_BASE64_CHARS: 24_576,
  MAX_OUTPUT_CHUNK_BYTES: 32_768,
  MAX_OUTPUT_BASE64_CHARS: 49_152,
  MAX_CONCURRENT_SESSIONS: 8,
  MAX_CWD_BYTES: 4_096,
  MAX_REQUEST_ID_CHARS: 128,
  MAX_REASON_CHARS: 128,
  MAX_ERROR_CODE_CHARS: 64,
  MAX_ERROR_MESSAGE_CHARS: 512,
  MAX_SHELL_NAME_CHARS: 64,
  MAX_OWNER_ID_CHARS: 128,
  SNAPSHOT_CHUNK_RAW_BYTES: 16_384,
  MAX_SNAPSHOT_CHUNKS: 64,
  MAX_SNAPSHOT_BYTES: 64 * 16_384,
  TERMINAL_ID_MIN_LEN: 1,
  TERMINAL_ID_MAX_LEN: 64,
  SERVER_BROWSER_BACKPRESSURE_HIGH_WATER_BYTES: 524_288,
  SERVER_DAEMON_BACKPRESSURE_HIGH_WATER_BYTES: 524_288,
  EDGE_OUTPUT_BACKPRESSURE_SESSION_BYTES: 524_288,
  EDGE_OUTPUT_BACKPRESSURE_TOTAL_BYTES: 2_097_152,
  EDGE_REPLAY_MAX_BYTES_PER_SESSION: 262_144,
  EDGE_REPLAY_MAX_BYTES_TOTAL: 2_097_152,
} as const;

export const MACHINE_TERMINAL_ERROR = {
  INVALID_REQUEST: 'invalid_request',
  UNSUPPORTED: 'unsupported',
  TARGET_OFFLINE: 'target_offline',
  TARGET_FORBIDDEN: 'target_forbidden',
  EXEC_DISABLED: 'exec_disabled',
  RATE_LIMITED: 'rate_limited',
  BUSY: 'busy',
  DUPLICATE_TERMINAL_ID: 'duplicate_terminal_id',
  NOT_FOUND: 'not_found',
  INVALID_CWD: 'invalid_cwd',
  UNSUPPORTED_SHELL: 'unsupported_shell',
  SPAWN_FAILED: 'spawn_failed',
  IO_ERROR: 'io_error',
  OUTPUT_BACKPRESSURE: 'output_backpressure',
  AUTHORITY_REVOKED: 'authority_revoked',
  DAEMON_DISCONNECTED: 'daemon_disconnected',
  INTERNAL_ERROR: 'internal_error',
} as const;

export type MachineTerminalErrorCode =
  typeof MACHINE_TERMINAL_ERROR[keyof typeof MACHINE_TERMINAL_ERROR];

export const MACHINE_TERMINAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export interface MachineTerminalOpen {
  type: typeof MACHINE_TERMINAL_MSG.OPEN;
  terminalId: string;
  cols: number;
  rows: number;
  shell?: MachineTerminalShell;
  cwd?: string;
  requestId?: string;
  resumable?: boolean;
}

export interface MachineTerminalAttach {
  type: typeof MACHINE_TERMINAL_MSG.ATTACH;
  terminalId: string;
  sessionId?: string;
  cols: number;
  rows: number;
  afterSeq?: number;
  forceSnapshot?: boolean;
  requestId?: string;
}

export interface MachineTerminalInput {
  type: typeof MACHINE_TERMINAL_MSG.INPUT;
  terminalId: string;
  data: string;
}

export interface MachineTerminalResize {
  type: typeof MACHINE_TERMINAL_MSG.RESIZE;
  terminalId: string;
  cols: number;
  rows: number;
}

export interface MachineTerminalClose {
  type: typeof MACHINE_TERMINAL_MSG.CLOSE;
  terminalId: string;
  reason?: string;
}

export type MachineTerminalBrowserMessage =
  | MachineTerminalOpen
  | MachineTerminalAttach
  | MachineTerminalInput
  | MachineTerminalResize
  | MachineTerminalClose;

export type MachineTerminalReplayMode = 'none' | 'delta' | 'snapshot';

export interface MachineTerminalOpened {
  type: typeof MACHINE_TERMINAL_MSG.OPENED;
  terminalId: string;
  shell: string;
  cols: number;
  rows: number;
  pid?: number;
  requestId?: string;
  resumable?: boolean;
  resumed?: boolean;
  sessionId?: string;
  attachEpoch?: number;
  replayMode?: MachineTerminalReplayMode;
  snapshotSeq?: number;
}

export interface MachineTerminalOutput {
  type: typeof MACHINE_TERMINAL_MSG.OUTPUT;
  terminalId: string;
  data: string;
  seq: number;
}

export interface MachineTerminalSnapshot {
  type: typeof MACHINE_TERMINAL_MSG.SNAPSHOT;
  terminalId: string;
  data: string;
  seq: number;
  chunkIndex: number;
  totalChunks: number;
}

export interface MachineTerminalSyncSession {
  terminalId: string;
  ownerId: string;
  shell: string;
  cols: number;
  rows: number;
  pid?: number;
}

export interface MachineTerminalSyncExited {
  terminalId: string;
  ownerId: string;
  exitCode: number | null;
  signal?: string | null;
  reason?: string;
}

export interface MachineTerminalSync {
  type: typeof MACHINE_TERMINAL_MSG.SYNC;
  sessions: MachineTerminalSyncSession[];
  exited?: MachineTerminalSyncExited[];
}

export interface MachineTerminalExit {
  type: typeof MACHINE_TERMINAL_MSG.EXIT;
  terminalId: string;
  exitCode: number | null;
  signal?: string | null;
  reason?: string;
}

export interface MachineTerminalError {
  type: typeof MACHINE_TERMINAL_MSG.ERROR;
  terminalId?: string;
  code: MachineTerminalErrorCode | string;
  message?: string;
  requestId?: string;
}

export type MachineTerminalDaemonMessage =
  | MachineTerminalOpened
  | MachineTerminalOutput
  | MachineTerminalSnapshot
  | MachineTerminalSync
  | MachineTerminalExit
  | MachineTerminalError;

export type MachineTerminalValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: typeof MACHINE_TERMINAL_ERROR.INVALID_REQUEST; message: string };

export function isMachineTerminalMessageType(value: unknown): value is MachineTerminalMessageType {
  return typeof value === 'string'
    && (MACHINE_TERMINAL_BROWSER_MESSAGE_TYPES.has(value)
      || MACHINE_TERMINAL_DAEMON_MESSAGE_TYPES.has(value));
}

export function isMachineTerminalNamespaceType(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(`${MACHINE_TERMINAL_PROTOCOL_NAMESPACE}.`);
}

export function isValidMachineTerminalId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= MACHINE_TERMINAL_LIMITS.TERMINAL_ID_MIN_LEN
    && value.length <= MACHINE_TERMINAL_LIMITS.TERMINAL_ID_MAX_LEN
    && MACHINE_TERMINAL_ID_PATTERN.test(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isBoundedInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isOptionalBoundedString(value: unknown, maxChars: number): value is string | undefined {
  if (value === undefined) return true;
  return typeof value === 'string' && value.length <= maxChars && !value.includes('\0');
}

function isValidStrictBase64Chunk(
  value: unknown,
  maxDecodedBytes: number,
  maxBase64Chars: number,
): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > maxBase64Chars || value.length % 4 !== 0) return false;
  if (!STRICT_BASE64_PATTERN.test(value)) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const decodedLen = (value.length / 4) * 3 - padding;
  return decodedLen >= 1 && decodedLen <= maxDecodedBytes;
}

function fail(message: string): { ok: false; code: typeof MACHINE_TERMINAL_ERROR.INVALID_REQUEST; message: string } {
  return { ok: false, code: MACHINE_TERMINAL_ERROR.INVALID_REQUEST, message };
}

const OPEN_KEYS = new Set(['type', 'terminalId', 'cols', 'rows', 'shell', 'cwd', 'requestId', 'resumable']);
const ATTACH_KEYS = new Set(['type', 'terminalId', 'sessionId', 'cols', 'rows', 'afterSeq', 'forceSnapshot', 'requestId']);
const INPUT_KEYS = new Set(['type', 'terminalId', 'data']);
const RESIZE_KEYS = new Set(['type', 'terminalId', 'cols', 'rows']);
const CLOSE_KEYS = new Set(['type', 'terminalId', 'reason']);

const OPENED_KEYS = new Set([
  'type',
  'terminalId',
  'shell',
  'cols',
  'rows',
  'pid',
  'requestId',
  'resumable',
  'resumed',
  'sessionId',
  'attachEpoch',
  'replayMode',
  'snapshotSeq',
]);
const OUTPUT_KEYS = new Set(['type', 'terminalId', 'data', 'seq']);
const SNAPSHOT_KEYS = new Set(['type', 'terminalId', 'data', 'seq', 'chunkIndex', 'totalChunks']);
const SYNC_KEYS = new Set(['type', 'sessions', 'exited']);
const SYNC_SESSION_KEYS = new Set(['terminalId', 'ownerId', 'shell', 'cols', 'rows', 'pid']);
const SYNC_EXITED_KEYS = new Set(['terminalId', 'ownerId', 'exitCode', 'signal', 'reason']);
const EXIT_KEYS = new Set(['type', 'terminalId', 'exitCode', 'signal', 'reason']);
const ERROR_KEYS = new Set(['type', 'terminalId', 'code', 'message', 'requestId']);
const VALID_REPLAY_MODES: ReadonlySet<string> = new Set(['none', 'delta', 'snapshot']);

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function validateMachineTerminalBrowserMessage(
  value: unknown,
): MachineTerminalValidationResult<MachineTerminalBrowserMessage> {
  if (!isPlainRecord(value)) return fail('expected object payload');
  const { type, terminalId } = value;
  if (typeof type !== 'string' || !MACHINE_TERMINAL_BROWSER_MESSAGE_TYPES.has(type)) {
    return fail('unsupported browser terminal message type');
  }
  if (!isValidMachineTerminalId(terminalId)) {
    return fail('invalid terminalId');
  }

  switch (type) {
    case MACHINE_TERMINAL_MSG.OPEN: {
      if (!hasOnlyKeys(value, OPEN_KEYS)) return fail('unexpected property in open');
      if (!isBoundedInt(value.cols, MACHINE_TERMINAL_LIMITS.MIN_COLS, MACHINE_TERMINAL_LIMITS.MAX_COLS)) {
        return fail('invalid cols');
      }
      if (!isBoundedInt(value.rows, MACHINE_TERMINAL_LIMITS.MIN_ROWS, MACHINE_TERMINAL_LIMITS.MAX_ROWS)) {
        return fail('invalid rows');
      }
      if (value.shell !== undefined && (typeof value.shell !== 'string' || !VALID_SHELLS.has(value.shell))) {
        return fail('invalid shell');
      }
      if (value.cwd !== undefined) {
        if (
          typeof value.cwd !== 'string'
          || value.cwd.length === 0
          || value.cwd.includes('\0')
          || utf8ByteLength(value.cwd) > MACHINE_TERMINAL_LIMITS.MAX_CWD_BYTES
        ) {
          return fail('invalid cwd');
        }
      }
      if (!isOptionalBoundedString(value.requestId, MACHINE_TERMINAL_LIMITS.MAX_REQUEST_ID_CHARS)) {
        return fail('invalid requestId');
      }
      if (value.resumable !== undefined && typeof value.resumable !== 'boolean') {
        return fail('invalid resumable');
      }
      return {
        ok: true,
        value: {
          type,
          terminalId,
          cols: value.cols,
          rows: value.rows,
          ...(value.shell !== undefined ? { shell: value.shell as MachineTerminalShell } : {}),
          ...(value.cwd !== undefined ? { cwd: value.cwd } : {}),
          ...(value.requestId !== undefined ? { requestId: value.requestId } : {}),
          ...(value.resumable !== undefined ? { resumable: value.resumable } : {}),
        },
      };
    }

    case MACHINE_TERMINAL_MSG.ATTACH: {
      if (!hasOnlyKeys(value, ATTACH_KEYS)) return fail('unexpected property in attach');
      if (value.sessionId !== undefined && !isValidMachineTerminalId(value.sessionId)) {
        return fail('invalid sessionId');
      }
      if (!isBoundedInt(value.cols, MACHINE_TERMINAL_LIMITS.MIN_COLS, MACHINE_TERMINAL_LIMITS.MAX_COLS)) {
        return fail('invalid cols');
      }
      if (!isBoundedInt(value.rows, MACHINE_TERMINAL_LIMITS.MIN_ROWS, MACHINE_TERMINAL_LIMITS.MAX_ROWS)) {
        return fail('invalid rows');
      }
      if (value.afterSeq !== undefined && !isBoundedInt(value.afterSeq, 0, Number.MAX_SAFE_INTEGER)) {
        return fail('invalid afterSeq');
      }
      if (value.forceSnapshot !== undefined && typeof value.forceSnapshot !== 'boolean') {
        return fail('invalid forceSnapshot');
      }
      if (!isOptionalBoundedString(value.requestId, MACHINE_TERMINAL_LIMITS.MAX_REQUEST_ID_CHARS)) {
        return fail('invalid requestId');
      }
      return {
        ok: true,
        value: {
          type,
          terminalId,
          ...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
          cols: value.cols,
          rows: value.rows,
          ...(value.afterSeq !== undefined ? { afterSeq: value.afterSeq } : {}),
          ...(value.forceSnapshot !== undefined ? { forceSnapshot: value.forceSnapshot } : {}),
          ...(value.requestId !== undefined ? { requestId: value.requestId } : {}),
        },
      };
    }

    case MACHINE_TERMINAL_MSG.INPUT: {
      if (!hasOnlyKeys(value, INPUT_KEYS)) return fail('unexpected property in input');
      if (
        !isValidStrictBase64Chunk(
          value.data,
          MACHINE_TERMINAL_LIMITS.MAX_INPUT_BYTES,
          MACHINE_TERMINAL_LIMITS.MAX_INPUT_BASE64_CHARS,
        )
      ) {
        return fail('invalid base64 input chunk');
      }
      return { ok: true, value: { type, terminalId, data: value.data } };
    }

    case MACHINE_TERMINAL_MSG.RESIZE: {
      if (!hasOnlyKeys(value, RESIZE_KEYS)) return fail('unexpected property in resize');
      if (!isBoundedInt(value.cols, MACHINE_TERMINAL_LIMITS.MIN_COLS, MACHINE_TERMINAL_LIMITS.MAX_COLS)) {
        return fail('invalid cols');
      }
      if (!isBoundedInt(value.rows, MACHINE_TERMINAL_LIMITS.MIN_ROWS, MACHINE_TERMINAL_LIMITS.MAX_ROWS)) {
        return fail('invalid rows');
      }
      return { ok: true, value: { type, terminalId, cols: value.cols, rows: value.rows } };
    }

    case MACHINE_TERMINAL_MSG.CLOSE: {
      if (!hasOnlyKeys(value, CLOSE_KEYS)) return fail('unexpected property in close');
      if (!isOptionalBoundedString(value.reason, MACHINE_TERMINAL_LIMITS.MAX_REASON_CHARS)) {
        return fail('invalid reason');
      }
      return {
        ok: true,
        value: {
          type,
          terminalId,
          ...(value.reason !== undefined ? { reason: value.reason } : {}),
        },
      };
    }

    default:
      return fail('unsupported browser terminal message type');
  }
}

export function validateMachineTerminalDaemonMessage(
  value: unknown,
): MachineTerminalValidationResult<MachineTerminalDaemonMessage> {
  if (!isPlainRecord(value)) return fail('expected object payload');
  const { type } = value;
  if (typeof type !== 'string' || !MACHINE_TERMINAL_DAEMON_MESSAGE_TYPES.has(type)) {
    return fail('unsupported daemon terminal message type');
  }

  switch (type) {
    case MACHINE_TERMINAL_MSG.OPENED: {
      if (!hasOnlyKeys(value, OPENED_KEYS)) return fail('unexpected property in opened');
      if (!isValidMachineTerminalId(value.terminalId)) return fail('invalid terminalId');
      if (
        typeof value.shell !== 'string'
        || value.shell.length === 0
        || value.shell.length > MACHINE_TERMINAL_LIMITS.MAX_SHELL_NAME_CHARS
        || value.shell.includes('\0')
      ) {
        return fail('invalid shell');
      }
      if (!isBoundedInt(value.cols, MACHINE_TERMINAL_LIMITS.MIN_COLS, MACHINE_TERMINAL_LIMITS.MAX_COLS)) {
        return fail('invalid cols');
      }
      if (!isBoundedInt(value.rows, MACHINE_TERMINAL_LIMITS.MIN_ROWS, MACHINE_TERMINAL_LIMITS.MAX_ROWS)) {
        return fail('invalid rows');
      }
      if (value.pid !== undefined && !isBoundedInt(value.pid, 0, Number.MAX_SAFE_INTEGER)) {
        return fail('invalid pid');
      }
      if (!isOptionalBoundedString(value.requestId, MACHINE_TERMINAL_LIMITS.MAX_REQUEST_ID_CHARS)) {
        return fail('invalid requestId');
      }
      if (value.resumable !== undefined && typeof value.resumable !== 'boolean') {
        return fail('invalid resumable');
      }
      if (value.resumed !== undefined && typeof value.resumed !== 'boolean') {
        return fail('invalid resumed');
      }
      if (value.sessionId !== undefined && !isValidMachineTerminalId(value.sessionId)) {
        return fail('invalid sessionId');
      }
      if (value.attachEpoch !== undefined && !isBoundedInt(value.attachEpoch, 1, Number.MAX_SAFE_INTEGER)) {
        return fail('invalid attachEpoch');
      }
      if (value.replayMode !== undefined && (typeof value.replayMode !== 'string' || !VALID_REPLAY_MODES.has(value.replayMode))) {
        return fail('invalid replayMode');
      }
      if (value.snapshotSeq !== undefined && !isBoundedInt(value.snapshotSeq, 0, Number.MAX_SAFE_INTEGER)) {
        return fail('invalid snapshotSeq');
      }
      return {
        ok: true,
        value: {
          type,
          terminalId: value.terminalId,
          shell: value.shell,
          cols: value.cols,
          rows: value.rows,
          ...(value.pid !== undefined ? { pid: value.pid } : {}),
          ...(value.requestId !== undefined ? { requestId: value.requestId } : {}),
          ...(value.resumable !== undefined ? { resumable: value.resumable } : {}),
          ...(value.resumed !== undefined ? { resumed: value.resumed } : {}),
          ...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
          ...(value.attachEpoch !== undefined ? { attachEpoch: value.attachEpoch } : {}),
          ...(value.replayMode !== undefined ? { replayMode: value.replayMode as MachineTerminalReplayMode } : {}),
          ...(value.snapshotSeq !== undefined ? { snapshotSeq: value.snapshotSeq } : {}),
        },
      };
    }

    case MACHINE_TERMINAL_MSG.OUTPUT: {
      if (!hasOnlyKeys(value, OUTPUT_KEYS)) return fail('unexpected property in output');
      if (!isValidMachineTerminalId(value.terminalId)) return fail('invalid terminalId');
      if (
        !isValidStrictBase64Chunk(
          value.data,
          MACHINE_TERMINAL_LIMITS.MAX_OUTPUT_CHUNK_BYTES,
          MACHINE_TERMINAL_LIMITS.MAX_OUTPUT_BASE64_CHARS,
        )
      ) {
        return fail('invalid base64 output chunk');
      }
      if (!isBoundedInt(value.seq, 1, Number.MAX_SAFE_INTEGER)) {
        return fail('invalid output seq');
      }
      return {
        ok: true,
        value: { type, terminalId: value.terminalId, data: value.data, seq: value.seq },
      };
    }

    case MACHINE_TERMINAL_MSG.SNAPSHOT: {
      if (!hasOnlyKeys(value, SNAPSHOT_KEYS)) return fail('unexpected property in snapshot');
      if (!isValidMachineTerminalId(value.terminalId)) return fail('invalid terminalId');
      if (
        !isValidStrictBase64Chunk(
          value.data,
          MACHINE_TERMINAL_LIMITS.MAX_OUTPUT_CHUNK_BYTES,
          MACHINE_TERMINAL_LIMITS.MAX_OUTPUT_BASE64_CHARS,
        )
      ) {
        return fail('invalid base64 snapshot chunk');
      }
      if (!isBoundedInt(value.seq, 0, Number.MAX_SAFE_INTEGER)) {
        return fail('invalid snapshot seq');
      }
      if (!isBoundedInt(value.totalChunks, 1, MACHINE_TERMINAL_LIMITS.MAX_SNAPSHOT_CHUNKS)) {
        return fail('invalid totalChunks');
      }
      if (!isBoundedInt(value.chunkIndex, 0, value.totalChunks - 1)) {
        return fail('invalid chunkIndex');
      }
      return {
        ok: true,
        value: {
          type,
          terminalId: value.terminalId,
          data: value.data,
          seq: value.seq,
          chunkIndex: value.chunkIndex,
          totalChunks: value.totalChunks,
        },
      };
    }

    case MACHINE_TERMINAL_MSG.SYNC: {
      if (!hasOnlyKeys(value, SYNC_KEYS)) return fail('unexpected property in sync');
      if (!Array.isArray(value.sessions) || value.sessions.length > MACHINE_TERMINAL_LIMITS.MAX_CONCURRENT_SESSIONS) {
        return fail('invalid sync sessions');
      }
      const sessions: MachineTerminalSyncSession[] = [];
      for (const item of value.sessions) {
        if (!isPlainRecord(item) || !hasOnlyKeys(item, SYNC_SESSION_KEYS)) {
          return fail('invalid sync session entry');
        }
        if (!isValidMachineTerminalId(item.terminalId)) return fail('invalid sync terminalId');
        if (
          typeof item.ownerId !== 'string'
          || item.ownerId.length === 0
          || item.ownerId.length > MACHINE_TERMINAL_LIMITS.MAX_OWNER_ID_CHARS
          || item.ownerId.includes('\0')
        ) {
          return fail('invalid sync ownerId');
        }
        if (
          typeof item.shell !== 'string'
          || item.shell.length === 0
          || item.shell.length > MACHINE_TERMINAL_LIMITS.MAX_SHELL_NAME_CHARS
          || item.shell.includes('\0')
        ) {
          return fail('invalid sync shell');
        }
        if (!isBoundedInt(item.cols, MACHINE_TERMINAL_LIMITS.MIN_COLS, MACHINE_TERMINAL_LIMITS.MAX_COLS)) {
          return fail('invalid sync cols');
        }
        if (!isBoundedInt(item.rows, MACHINE_TERMINAL_LIMITS.MIN_ROWS, MACHINE_TERMINAL_LIMITS.MAX_ROWS)) {
          return fail('invalid sync rows');
        }
        if (item.pid !== undefined && !isBoundedInt(item.pid, 0, Number.MAX_SAFE_INTEGER)) {
          return fail('invalid sync pid');
        }
        sessions.push({
          terminalId: item.terminalId,
          ownerId: item.ownerId,
          shell: item.shell,
          cols: item.cols,
          rows: item.rows,
          ...(item.pid !== undefined ? { pid: item.pid } : {}),
        });
      }
      let exited: MachineTerminalSyncExited[] | undefined;
      if (value.exited !== undefined) {
        if (!Array.isArray(value.exited) || value.exited.length > MACHINE_TERMINAL_LIMITS.MAX_CONCURRENT_SESSIONS * 2) {
          return fail('invalid sync exited list');
        }
        exited = [];
        for (const item of value.exited) {
          if (!isPlainRecord(item) || !hasOnlyKeys(item, SYNC_EXITED_KEYS)) {
            return fail('invalid sync exited entry');
          }
          if (!isValidMachineTerminalId(item.terminalId)) return fail('invalid sync exited terminalId');
          if (
            typeof item.ownerId !== 'string'
            || item.ownerId.length === 0
            || item.ownerId.length > MACHINE_TERMINAL_LIMITS.MAX_OWNER_ID_CHARS
            || item.ownerId.includes('\0')
          ) {
            return fail('invalid sync exited ownerId');
          }
          if (item.exitCode !== null && !isBoundedInt(item.exitCode, -2_147_483_648, 2_147_483_647)) {
            return fail('invalid sync exitCode');
          }
          if (item.signal !== undefined && item.signal !== null) {
            if (typeof item.signal !== 'string' || item.signal.length > 64 || item.signal.includes('\0')) {
              return fail('invalid sync signal');
            }
          }
          if (!isOptionalBoundedString(item.reason, MACHINE_TERMINAL_LIMITS.MAX_REASON_CHARS)) {
            return fail('invalid sync reason');
          }
          exited.push({
            terminalId: item.terminalId,
            ownerId: item.ownerId,
            exitCode: item.exitCode,
            ...(item.signal !== undefined ? { signal: item.signal } : {}),
            ...(item.reason !== undefined ? { reason: item.reason } : {}),
          });
        }
      }
      return {
        ok: true,
        value: {
          type,
          sessions,
          ...(exited !== undefined ? { exited } : {}),
        },
      };
    }

    case MACHINE_TERMINAL_MSG.EXIT: {
      if (!hasOnlyKeys(value, EXIT_KEYS)) return fail('unexpected property in exit');
      if (!isValidMachineTerminalId(value.terminalId)) return fail('invalid terminalId');
      if (value.exitCode !== null && !isBoundedInt(value.exitCode, -2_147_483_648, 2_147_483_647)) {
        return fail('invalid exitCode');
      }
      if (value.signal !== undefined && value.signal !== null) {
        if (typeof value.signal !== 'string' || value.signal.length > 64 || value.signal.includes('\0')) {
          return fail('invalid signal');
        }
      }
      if (!isOptionalBoundedString(value.reason, MACHINE_TERMINAL_LIMITS.MAX_REASON_CHARS)) {
        return fail('invalid reason');
      }
      return {
        ok: true,
        value: {
          type,
          terminalId: value.terminalId,
          exitCode: value.exitCode,
          ...(value.signal !== undefined ? { signal: value.signal } : {}),
          ...(value.reason !== undefined ? { reason: value.reason } : {}),
        },
      };
    }

    case MACHINE_TERMINAL_MSG.ERROR: {
      if (!hasOnlyKeys(value, ERROR_KEYS)) return fail('unexpected property in error');
      if (value.terminalId !== undefined && !isValidMachineTerminalId(value.terminalId)) {
        return fail('invalid terminalId');
      }
      if (
        typeof value.code !== 'string'
        || value.code.length === 0
        || value.code.length > MACHINE_TERMINAL_LIMITS.MAX_ERROR_CODE_CHARS
        || value.code.includes('\0')
      ) {
        return fail('invalid error code');
      }
      if (!isOptionalBoundedString(value.message, MACHINE_TERMINAL_LIMITS.MAX_ERROR_MESSAGE_CHARS)) {
        return fail('invalid error message');
      }
      if (!isOptionalBoundedString(value.requestId, MACHINE_TERMINAL_LIMITS.MAX_REQUEST_ID_CHARS)) {
        return fail('invalid requestId');
      }
      return {
        ok: true,
        value: {
          type,
          ...(value.terminalId !== undefined ? { terminalId: value.terminalId } : {}),
          code: value.code,
          ...(value.message !== undefined ? { message: value.message } : {}),
          ...(value.requestId !== undefined ? { requestId: value.requestId } : {}),
        },
      };
    }

    default:
      return fail('unsupported daemon terminal message type');
  }
}

export function encodeMachineTerminalBytes(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function decodeMachineTerminalBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
