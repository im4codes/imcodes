import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildShellHistoryLaunchArgsArray,
  isShellLikeAgentType,
  resolveShellBin,
} from '../agent/shell-history.js';
import { imcodesStatePath } from '../util/imcodes-state-dir.js';
import logger from '../util/logger.js';

export const RUST_PTY_REPLAY_MAX_BYTES = 128 * 1024;
export const RUST_PTY_DEFAULT_MAX_SESSIONS = 64;
const RUST_PTY_OPEN_TIMEOUT_MS = 10_000;
const RUST_PTY_CLOSE_WAIT_MS = 2_500;
const RUST_PTY_STOP_KILL_TIMEOUT_MS = 2_000;
const RUST_PTY_INPUT_CHUNK_BYTES = 16_384;
const RUST_PTY_MAX_COLS = 500;
const RUST_PTY_MAX_ROWS = 200;
const RUST_PTY_CRASH_WINDOW_MS = 10_000;
const RUST_PTY_MAX_CRASH_RESTARTS = 3;
const RUST_PTY_CRASH_RESTART_DELAY_MS = 200;

export interface PtyLaunchSpec {
  shell?: string;
  shellBin?: string | null;
  agentType?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export interface PtySessionMeta {
  sessionName: string;
  pid?: number;
  shell: string;
  cols: number;
  rows: number;
  cwd?: string;
  alive: boolean;
}

export interface PtySessionExitInfo {
  sessionName: string;
  exitCode?: number;
  signal?: string;
  reason?: string;
  hostCrash?: boolean;
}

export interface RustPtyHostOptions {
  binaryPath?: string | null;
  maxSessions?: number;
  replayMaxBytes?: number;
  disableAutoResolve?: boolean;
}

interface PendingOpen {
  resolve: (meta: PtySessionMeta) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  requestId: string;
}

interface PendingClose {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PtySessionState {
  sessionName: string;
  alive: boolean;
  opening: boolean;
  closing: boolean;
  pid?: number;
  shell: string;
  cols: number;
  rows: number;
  cwd?: string;
  launchSpec: {
    shell?: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
  };
}

/**
 * Bounded byte ring buffer retaining the most recent PTY output chunks up to `maxBytes`
 * for instant terminal replay when a WebSocket client attaches or reconnects.
 */
export class BoundedReplayBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  readonly maxBytes: number;

  constructor(maxBytes = RUST_PTY_REPLAY_MAX_BYTES) {
    this.maxBytes = Math.max(1024, maxBytes);
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.maxBytes) {
      this.chunks = [Buffer.from(chunk.subarray(chunk.length - this.maxBytes))];
      this.totalBytes = this.maxBytes;
      return;
    }
    this.chunks.push(Buffer.from(chunk));
    this.totalBytes += chunk.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const dropped = this.chunks.shift()!;
      this.totalBytes -= dropped.length;
    }
  }

  snapshot(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    return this.chunks.length === 1 ? Buffer.from(this.chunks[0]) : Buffer.concat(this.chunks);
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false;
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    if (/\.(mjs|cjs|js)$/i.test(filePath)) return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function clampDim(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function resolveBinaryFromEnvOrDisk(): string | null {
  const backendPref = process.env.IMCODES_SHELL_BACKEND?.trim().toLowerCase();
  if (backendPref === 'tmux') return null;

  const explicitBin = process.env.IMCODES_EDGE_BIN?.trim();
  if (explicitBin) {
    const resolved = resolve(explicitBin);
    return isExecutableFile(resolved) ? resolved : null;
  }

  // Keep existing Vitest unit tests that mock tmux.js on their tmux mock path unless
  // explicitly opted in via IMCODES_EDGE_BIN or IMCODES_SHELL_BACKEND=rust-pty.
  if (process.env.VITEST && backendPref !== 'rust-pty') {
    return null;
  }

  const binName = process.platform === 'win32' ? 'imcodes-edge.exe' : 'imcodes-edge';
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, '../../crates/imcodes-edge/target/release', binName),
    resolve(moduleDir, '../../crates/imcodes-edge/target/debug', binName),
    resolve(moduleDir, '../../target/release', binName),
    resolve(moduleDir, '../../target/debug', binName),
    resolve(moduleDir, '../../bin', binName),
    resolve(moduleDir, '../bin', binName),
    imcodesStatePath('bin', binName),
  ];

  if (process.platform === 'win32') {
    const programData = process.env.ProgramData?.trim() || 'C:\\ProgramData';
    const localAppData = process.env.LOCALAPPDATA?.trim();
    candidates.push(join(programData, 'IM.codes', 'node', binName));
    if (localAppData) candidates.push(join(localAppData, 'IM.codes', 'node', binName));
  } else {
    candidates.push(`/usr/local/bin/${binName}`, `/opt/homebrew/bin/${binName}`);
  }

  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed) candidates.push(join(trimmed, binName));
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Manages a single long-lived `imcodes-edge --pty-host` child process multiplexing
 * native OS PTYs for daemon `shell` and `script` main/sub-sessions.
 */
export class RustPtyHost {
  private readonly explicitBinaryPath: string | null | undefined;
  private readonly disableAutoResolve: boolean;
  private readonly maxSessions: number;
  private readonly replayMaxBytes: number;

  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutRemainder = '';
  private shuttingDown = false;
  private nextRequestSeq = 1;
  private crashTimestamps: number[] = [];
  private autoRestartTimer: ReturnType<typeof setTimeout> | null = null;

  private sessions = new Map<string, PtySessionState>();
  private replays = new Map<string, BoundedReplayBuffer>();
  private sessionListeners = new Map<string, {
    dataSubs: Set<(data: Buffer) => void>;
    exitSubs: Set<(info: PtySessionExitInfo) => void>;
  }>();
  private pendingOpens = new Map<string, PendingOpen>();
  private pendingCloses = new Map<string, PendingClose>();
  private globalExitListeners = new Set<(info: PtySessionExitInfo) => void>();

  constructor(options: RustPtyHostOptions = {}) {
    this.explicitBinaryPath = options.binaryPath;
    this.disableAutoResolve = Boolean(options.disableAutoResolve);
    this.maxSessions = options.maxSessions ?? RUST_PTY_DEFAULT_MAX_SESSIONS;
    this.replayMaxBytes = options.replayMaxBytes ?? RUST_PTY_REPLAY_MAX_BYTES;
  }

  resolveBinary(): string | null {
    if (this.explicitBinaryPath !== undefined) {
      if (!this.explicitBinaryPath) return null;
      return isExecutableFile(this.explicitBinaryPath) ? this.explicitBinaryPath : null;
    }
    if (this.disableAutoResolve) return null;
    return resolveBinaryFromEnvOrDisk();
  }

  isAvailable(): boolean {
    if (process.env.IMCODES_SHELL_BACKEND?.trim().toLowerCase() === 'tmux') {
      return false;
    }
    return this.resolveBinary() !== null;
  }

  hasSession(sessionName: string): boolean {
    return this.sessions.has(sessionName);
  }

  isAlive(sessionName: string): boolean {
    const state = this.sessions.get(sessionName);
    return Boolean(state && (state.alive || state.opening) && !state.closing);
  }

  listSessions(): string[] {
    const out: string[] = [];
    for (const [name, state] of this.sessions) {
      if ((state.alive || state.opening) && !state.closing) out.push(name);
    }
    return out;
  }

  getSessionPid(sessionName: string): number | undefined {
    return this.sessions.get(sessionName)?.pid;
  }

  getSessionDimensions(sessionName: string): { cols: number; rows: number } | null {
    const state = this.sessions.get(sessionName);
    if (!state) return null;
    return { cols: state.cols, rows: state.rows };
  }

  getReplay(sessionName: string): Buffer {
    return this.replays.get(sessionName)?.snapshot() ?? Buffer.alloc(0);
  }

  onAnySessionExit(cb: (info: PtySessionExitInfo) => void): () => void {
    this.globalExitListeners.add(cb);
    return () => {
      this.globalExitListeners.delete(cb);
    };
  }

  /**
   * Subscribe to raw PTY bytes for a session.
   * When `replay` is true and a replay buffer exists, the buffered snapshot is
   * delivered synchronously before live chunks arrive so zero bytes are lost or duplicated.
   */
  subscribe(
    sessionName: string,
    onData: (data: Buffer) => void,
    options?: {
      replay?: boolean;
      onExit?: (info: PtySessionExitInfo) => void;
    },
  ): () => void {
    if (options?.replay) {
      const snap = this.getReplay(sessionName);
      if (snap.length > 0) {
        try {
          onData(snap);
        } catch (err) {
          logger.warn({ sessionName, err }, 'RustPtyHost replay listener error');
        }
      }
    }

    let entry = this.sessionListeners.get(sessionName);
    if (!entry) {
      entry = { dataSubs: new Set(), exitSubs: new Set() };
      this.sessionListeners.set(sessionName, entry);
    }
    entry.dataSubs.add(onData);
    if (options?.onExit) entry.exitSubs.add(options.onExit);

    return () => {
      entry.dataSubs.delete(onData);
      if (options?.onExit) entry.exitSubs.delete(options.onExit);
      if (entry.dataSubs.size === 0 && entry.exitSubs.size === 0 && this.sessionListeners.get(sessionName) === entry) {
        this.sessionListeners.delete(sessionName);
      }
    };
  }

  async openSession(sessionName: string, spec: PtyLaunchSpec = {}): Promise<PtySessionMeta> {
    if (this.sessions.has(sessionName)) {
      await this.closeSession(sessionName, 'reopen');
    }

    this.ensureStarted();

    const cols = clampDim(spec.cols, 1, RUST_PTY_MAX_COLS, 80);
    const rows = clampDim(spec.rows, 1, RUST_PTY_MAX_ROWS, 24);
    const shell = spec.shell ?? resolveShellBin(spec.shellBin);
    const args = spec.args ?? (isShellLikeAgentType(spec.agentType ?? 'shell')
      ? buildShellHistoryLaunchArgsArray(spec.shellBin ?? shell, sessionName)
      : []);
    const cwd = spec.cwd;
    const env = spec.env;

    const replay = this.replays.get(sessionName) ?? new BoundedReplayBuffer(this.replayMaxBytes);
    replay.clear();
    this.replays.set(sessionName, replay);

    const state: PtySessionState = {
      sessionName,
      alive: false,
      opening: true,
      closing: false,
      shell,
      cols,
      rows,
      cwd,
      launchSpec: {
        shell,
        args,
        cwd,
        env: env ? { ...env } : undefined,
      },
    };
    this.sessions.set(sessionName, state);

    const requestId = `open-${this.nextRequestSeq++}`;
    return await new Promise<PtySessionMeta>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(sessionName);
        if (this.sessions.get(sessionName) === state) {
          this.sessions.delete(sessionName);
        }
        try {
          this.writeFrame({
            type: 'machine.terminal.close',
            terminalId: sessionName,
            reason: 'open_timeout',
          });
        } catch {
          // ignore
        }
        rejectPromise(new Error(`RustPtyHost open timed out for ${sessionName}`));
      }, RUST_PTY_OPEN_TIMEOUT_MS);

      this.pendingOpens.set(sessionName, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
        requestId,
      });

      try {
        this.writeFrame({
          type: 'machine.terminal.open',
          terminalId: sessionName,
          requestId,
          cols,
          rows,
          shell,
          args,
          ...(cwd ? { cwd } : {}),
          ...(env && Object.keys(env).length > 0 ? { env } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingOpens.delete(sessionName);
        if (this.sessions.get(sessionName) === state) {
          this.sessions.delete(sessionName);
        }
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendInput(sessionName: string, data: string | Buffer): void {
    const state = this.sessions.get(sessionName);
    if (!state || !state.alive || state.closing) {
      throw new Error(`RustPtyHost session not alive: ${sessionName}`);
    }
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    if (buf.length === 0) return;

    for (let offset = 0; offset < buf.length; offset += RUST_PTY_INPUT_CHUNK_BYTES) {
      const chunk = buf.subarray(offset, offset + RUST_PTY_INPUT_CHUNK_BYTES);
      this.writeFrame({
        type: 'machine.terminal.input',
        terminalId: sessionName,
        data: chunk.toString('base64'),
      });
    }
  }

  resizeSession(sessionName: string, cols: number, rows: number): void {
    const state = this.sessions.get(sessionName);
    if (!state || state.closing) return;
    const boundedCols = clampDim(cols, 1, RUST_PTY_MAX_COLS, state.cols);
    const boundedRows = clampDim(rows, 1, RUST_PTY_MAX_ROWS, state.rows);
    state.cols = boundedCols;
    state.rows = boundedRows;
    if (!state.alive || !this.child) return;
    this.writeFrame({
      type: 'machine.terminal.resize',
      terminalId: sessionName,
      cols: boundedCols,
      rows: boundedRows,
    });
  }

  async closeSession(sessionName: string, reason = 'closed'): Promise<void> {
    const state = this.sessions.get(sessionName);
    if (!state) {
      this.replays.delete(sessionName);
      return;
    }

    state.closing = true;
    const pendingOpen = this.pendingOpens.get(sessionName);
    if (pendingOpen) {
      clearTimeout(pendingOpen.timer);
      this.pendingOpens.delete(sessionName);
      pendingOpen.reject(new Error(`Session ${sessionName} closed before opening completed`));
    }

    if (this.child && state.alive) {
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(() => {
          this.pendingCloses.delete(sessionName);
          resolveWait();
        }, RUST_PTY_CLOSE_WAIT_MS);
        this.pendingCloses.set(sessionName, { resolve: resolveWait, timer });
        try {
          this.writeFrame({
            type: 'machine.terminal.close',
            terminalId: sessionName,
            reason,
          });
        } catch {
          clearTimeout(timer);
          this.pendingCloses.delete(sessionName);
          resolveWait();
        }
      });
    } else if (this.child && state.opening) {
      try {
        this.writeFrame({
          type: 'machine.terminal.close',
          terminalId: sessionName,
          reason,
        });
      } catch {
        // ignore
      }
    }

    if (this.sessions.get(sessionName) === state) {
      this.sessions.delete(sessionName);
    }
    this.replays.delete(sessionName);
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.autoRestartTimer) {
      clearTimeout(this.autoRestartTimer);
      this.autoRestartTimer = null;
    }

    for (const [sessionName, pending] of this.pendingOpens) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`RustPtyHost shutting down while opening ${sessionName}`));
    }
    this.pendingOpens.clear();

    const child = this.child;
    if (!child) {
      this.sessions.clear();
      this.replays.clear();
      this.shuttingDown = false;
      return;
    }

    await new Promise<void>((resolveShutdown) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolveShutdown();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, RUST_PTY_STOP_KILL_TIMEOUT_MS);

      child.once('exit', finish);
      try {
        child.stdin.end();
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
        }
      }
    });

    this.child = null;
    this.stdoutRemainder = '';
    for (const pending of this.pendingCloses.values()) {
      clearTimeout(pending.timer);
      pending.resolve();
    }
    this.pendingCloses.clear();
    this.sessions.clear();
    this.replays.clear();
    this.shuttingDown = false;
  }

  private ensureStarted(): void {
    if (this.child && !this.child.killed && this.child.exitCode === null) return;

    const binPath = this.resolveBinary();
    if (!binPath) {
      throw new Error('imcodes-edge binary not found for RustPtyHost');
    }

    const args = ['--pty-host', '--max-sessions', String(this.maxSessions)];
    const isJsHelper = /\.(mjs|cjs|js)$/i.test(binPath);
    const command = isJsHelper ? process.execPath : binPath;
    const spawnArgs = isJsHelper ? [binPath, ...args] : args;

    const child = spawn(command, spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.stdoutRemainder = '';

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      this.handleStdoutChunk(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) logger.warn({ stderr: text }, 'imcodes-edge --pty-host stderr');
    });

    child.on('error', (err) => {
      if (this.child !== child) return;
      logger.error({ err }, 'imcodes-edge --pty-host process error');
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.stdoutRemainder = '';
      this.handleChildExit(code, signal);
    });
  }

  private writeFrame(payload: Record<string, unknown>): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.stdin.destroyed) {
      throw new Error('RustPtyHost child process is not running');
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleStdoutChunk(chunk: Buffer): void {
    const text = this.stdoutRemainder + chunk.toString('utf8');
    const lines = text.split(/\r?\n/);
    this.stdoutRemainder = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch (err) {
        logger.warn({ err, line: trimmed.slice(0, 200) }, 'Invalid JSON line from --pty-host');
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const type = typeof msg.type === 'string' ? msg.type : '';
    const terminalId = typeof msg.terminalId === 'string' ? msg.terminalId : '';
    if (!terminalId) return;

    if (type === 'machine.terminal.opened') {
      const state = this.sessions.get(terminalId);
      if (state) {
        state.opening = false;
        state.alive = true;
        if (typeof msg.pid === 'number') state.pid = msg.pid;
        if (typeof msg.shell === 'string' && msg.shell) state.shell = msg.shell;
      }
      const pending = this.pendingOpens.get(terminalId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingOpens.delete(terminalId);
        pending.resolve({
          sessionName: terminalId,
          pid: typeof msg.pid === 'number' ? msg.pid : undefined,
          shell: typeof msg.shell === 'string' ? msg.shell : (state?.shell ?? 'shell'),
          cols: typeof msg.cols === 'number' ? msg.cols : (state?.cols ?? 80),
          rows: typeof msg.rows === 'number' ? msg.rows : (state?.rows ?? 24),
          cwd: state?.cwd,
          alive: true,
        });
      }
      return;
    }

    if (type === 'machine.terminal.output') {
      const b64 = typeof msg.data === 'string' ? msg.data : '';
      if (!b64) return;
      const raw = Buffer.from(b64, 'base64');
      if (raw.length === 0) return;

      let replay = this.replays.get(terminalId);
      if (!replay) {
        replay = new BoundedReplayBuffer(this.replayMaxBytes);
        this.replays.set(terminalId, replay);
      }
      replay.push(raw);

      const state = this.sessions.get(terminalId);
      if (state?.closing) return;
      const listeners = this.sessionListeners.get(terminalId);
      if (!listeners) return;
      for (const listener of [...listeners.dataSubs]) {
        try {
          listener(raw);
        } catch (err) {
          logger.warn({ terminalId, err }, 'RustPtyHost output listener error');
        }
      }
      return;
    }

    if (type === 'machine.terminal.exit') {
      const state = this.sessions.get(terminalId);
      const exitInfo: PtySessionExitInfo = {
        sessionName: terminalId,
        ...(typeof msg.exitCode === 'number' ? { exitCode: msg.exitCode } : {}),
        ...(typeof msg.signal === 'string' ? { signal: msg.signal } : {}),
        ...(typeof msg.reason === 'string' ? { reason: msg.reason } : {}),
      };

      const pendingOpen = this.pendingOpens.get(terminalId);
      if (pendingOpen) {
        clearTimeout(pendingOpen.timer);
        this.pendingOpens.delete(terminalId);
        pendingOpen.reject(new Error(`Session ${terminalId} exited during open`));
      }

      const pendingClose = this.pendingCloses.get(terminalId);
      if (pendingClose) {
        clearTimeout(pendingClose.timer);
        this.pendingCloses.delete(terminalId);
        pendingClose.resolve();
      }

      if (state) {
        state.alive = false;
        state.opening = false;
        const wasClosing = state.closing;
        this.sessions.delete(terminalId);
        if (!wasClosing) {
          this.notifyExit(state, exitInfo);
        } else {
          this.replays.delete(terminalId);
        }
      }
      return;
    }

    if (type === 'machine.terminal.error') {
      const code = typeof msg.code === 'string' ? msg.code : 'pty_error';
      const errMsg = typeof msg.message === 'string' ? msg.message : code;
      const pending = this.pendingOpens.get(terminalId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingOpens.delete(terminalId);
        this.sessions.delete(terminalId);
        pending.reject(new Error(`${code}: ${errMsg}`));
        return;
      }
      logger.warn({ terminalId, code, message: errMsg }, 'RustPtyHost terminal error');
    }
  }

  private handleChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    for (const [sessionName, pending] of this.pendingOpens) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`imcodes-edge --pty-host exited while opening ${sessionName}`));
    }
    this.pendingOpens.clear();

    for (const [, pending] of this.pendingCloses) {
      clearTimeout(pending.timer);
      pending.resolve();
    }
    this.pendingCloses.clear();

    const crashedSessions: PtySessionState[] = [];
    for (const [, state] of this.sessions) {
      state.alive = false;
      state.opening = false;
      if (!state.closing) crashedSessions.push(state);
    }
    this.sessions.clear();

    if (this.shuttingDown || crashedSessions.length === 0) return;

    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < RUST_PTY_CRASH_WINDOW_MS);
    this.crashTimestamps.push(now);

    logger.warn(
      { code, signal, affectedSessions: crashedSessions.map((s) => s.sessionName) },
      'imcodes-edge --pty-host exited unexpectedly',
    );

    if (this.crashTimestamps.length > RUST_PTY_MAX_CRASH_RESTARTS) {
      logger.error('RustPtyHost crash loop limit reached; notifying session exit without auto-reopen');
      for (const state of crashedSessions) {
        this.notifyExit(state, {
          sessionName: state.sessionName,
          exitCode: code ?? undefined,
          signal: signal ?? undefined,
          reason: 'pty_host_crashed',
          hostCrash: true,
        });
      }
      return;
    }

    // Re-register crashed sessions into sessions map while scheduling auto-restart so
    // existing data/exit listeners and replay buffers survive seamlessly across host restart.
    const toReopen: PtySessionState[] = [];
    for (const state of crashedSessions) {
      state.opening = true;
      this.sessions.set(state.sessionName, state);
      toReopen.push(state);
    }

    if (this.autoRestartTimer) clearTimeout(this.autoRestartTimer);
    this.autoRestartTimer = setTimeout(() => {
      this.autoRestartTimer = null;
      if (this.shuttingDown) return;
      try {
        this.ensureStarted();
      } catch (err) {
        logger.error({ err }, 'RustPtyHost failed to respawn after crash');
        for (const state of toReopen) {
          if (this.sessions.get(state.sessionName) === state) {
            this.sessions.delete(state.sessionName);
          }
          this.notifyExit(state, {
            sessionName: state.sessionName,
            reason: 'pty_host_respawn_failed',
            hostCrash: true,
          });
        }
        return;
      }

      for (const state of toReopen) {
        if (this.sessions.get(state.sessionName) !== state || state.closing) continue;
        const requestId = `reopen-${this.nextRequestSeq++}`;
        const timer = setTimeout(() => {
          this.pendingOpens.delete(state.sessionName);
          if (this.sessions.get(state.sessionName) === state) {
            this.sessions.delete(state.sessionName);
          }
          this.notifyExit(state, {
            sessionName: state.sessionName,
            reason: 'pty_host_reopen_timeout',
            hostCrash: true,
          });
        }, RUST_PTY_OPEN_TIMEOUT_MS);
        this.pendingOpens.set(state.sessionName, {
          requestId,
          timer,
          resolve: () => {},
          reject: () => {
            if (this.sessions.get(state.sessionName) === state) {
              this.sessions.delete(state.sessionName);
            }
            this.notifyExit(state, {
              sessionName: state.sessionName,
              reason: 'pty_host_reopen_failed',
              hostCrash: true,
            });
          },
        });
        try {
          this.writeFrame({
            type: 'machine.terminal.open',
            terminalId: state.sessionName,
            requestId,
            cols: state.cols,
            rows: state.rows,
            ...(state.launchSpec.shell ? { shell: state.launchSpec.shell } : {}),
            ...(state.launchSpec.args ? { args: state.launchSpec.args } : {}),
            ...(state.launchSpec.cwd ? { cwd: state.launchSpec.cwd } : {}),
            ...(state.launchSpec.env && Object.keys(state.launchSpec.env).length > 0
              ? { env: state.launchSpec.env }
              : {}),
          });
        } catch {
          clearTimeout(timer);
          this.pendingOpens.delete(state.sessionName);
          if (this.sessions.get(state.sessionName) === state) {
            this.sessions.delete(state.sessionName);
          }
          this.notifyExit(state, {
            sessionName: state.sessionName,
            reason: 'pty_host_reopen_write_failed',
            hostCrash: true,
          });
        }
      }
    }, RUST_PTY_CRASH_RESTART_DELAY_MS);
  }

  private notifyExit(state: PtySessionState, info: PtySessionExitInfo): void {
    const listeners = this.sessionListeners.get(state.sessionName);
    if (listeners) {
      for (const cb of [...listeners.exitSubs]) {
        try {
          cb(info);
        } catch (err) {
          logger.warn({ sessionName: info.sessionName, err }, 'RustPtyHost exit listener error');
        }
      }
    }
    for (const cb of [...this.globalExitListeners]) {
      try {
        cb(info);
      } catch (err) {
        logger.warn({ sessionName: info.sessionName, err }, 'RustPtyHost global exit listener error');
      }
    }
  }
}

export const rustPtyHost = new RustPtyHost();

export function usesRustPty(agentType?: string | null): boolean {
  return isShellLikeAgentType(agentType) && rustPtyHost.isAvailable();
}
