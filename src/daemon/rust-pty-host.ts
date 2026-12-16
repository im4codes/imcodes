import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildShellHistoryLaunchArgsArray,
  isShellLikeAgentType,
  resolveShellBin,
} from '../agent/shell-history.js';
import type { SessionRecord } from '../store/session-store.js';
import { execFileOffMainIdempotent } from '../util/exec-helper.js';
import { imcodesStatePath } from '../util/imcodes-state-dir.js';
import logger from '../util/logger.js';

export const RUST_PTY_REPLAY_MAX_BYTES = 128 * 1024;
export const RUST_PTY_DEFAULT_MAX_SESSIONS = 64;
export const RUST_PTY_STDIN_HIGH_WATER_BYTES = 512 * 1024;
const RUST_PTY_OPEN_TIMEOUT_MS = 10_000;
const RUST_PTY_CLOSE_WAIT_MS = 2_500;
const RUST_PTY_STOP_KILL_TIMEOUT_MS = 2_000;
const RUST_PTY_INPUT_CHUNK_BYTES = 16_384;
const RUST_PTY_MAX_COLS = 500;
const RUST_PTY_MAX_ROWS = 200;
const RUST_PTY_CRASH_WINDOW_MS = 10_000;
const RUST_PTY_MAX_CRASH_RESTARTS = 3;
const RUST_PTY_CRASH_RESTART_DELAY_MS = 200;
const RUST_PTY_MAX_ID_LEN = 128;
const RUST_PTY_CONTROL_RESERVE_BYTES = 64 * 1024;
const RUST_PTY_PROBE_TIMEOUT_MS = 2_500;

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
  openTimeoutMs?: number;
  closeWaitMs?: number;
  maxPendingStdinBytes?: number;
  probeBinary?: (binPath: string) => boolean | Promise<boolean>;
}

interface PendingOpen {
  resolve: (meta: PtySessionMeta) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  requestId: string;
}

interface PendingClose {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PtySessionState {
  sessionName: string;
  ptyId: string;
  generation: number;
  openRequestId?: string;
  openOutcomeResolved?: boolean;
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

interface PendingStdinChunk {
  line: string;
  bytes: number;
}

const binaryProbeCache = new Map<string, boolean>();
const binaryProbeInFlight = new Map<string, Promise<boolean>>();

/**
 * Map current OS + architecture to the packaged helper subdirectory under `dist/edge-helper/`.
 */
export function getEdgeHelperPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === 'linux') {
    if (arch === 'x64') return 'linux-x64';
    if (arch === 'arm64') return 'linux-arm64';
    if (arch === 'arm' || arch === 'armv7') return 'linux-armv7';
    return null;
  }
  if (platform === 'darwin') {
    if (arch === 'arm64' || arch === 'x64') return 'darwin-universal';
    return null;
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'win32-x64';
    return null;
  }
  return null;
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

async function defaultProbeBinarySupportsPtyHost(binPath: string): Promise<boolean> {
  if (/\.(mjs|cjs|js)$/i.test(binPath)) return true;
  let cacheKey: string;
  try {
    const st = statSync(binPath);
    cacheKey = `${binPath}:${st.size}:${Math.trunc(st.mtimeMs)}`;
    const cached = binaryProbeCache.get(cacheKey);
    if (cached !== undefined) return cached;
  } catch {
    return false;
  }

  const inFlight = binaryProbeInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const probe = (async () => {
    let supported = false;
    try {
      const { stdout, stderr } = await execFileOffMainIdempotent(binPath, ['--help'], {
        encoding: 'utf8',
        timeout: RUST_PTY_PROBE_TIMEOUT_MS,
        windowsHide: true,
      });
      const combined = `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`;
      supported = combined.includes('--pty-host');
    } catch (err) {
      const maybeOut = err && typeof err === 'object' ? (err as { stdout?: unknown; stderr?: unknown }) : null;
      const combined = `${typeof maybeOut?.stdout === 'string' ? maybeOut.stdout : ''}\n${typeof maybeOut?.stderr === 'string' ? maybeOut.stderr : ''}`;
      supported = combined.includes('--pty-host');
    }

    if (binaryProbeCache.size >= 64) binaryProbeCache.clear();
    binaryProbeCache.set(cacheKey, supported);
    return supported;
  })().finally(() => {
    binaryProbeInFlight.delete(cacheKey);
  });

  binaryProbeInFlight.set(cacheKey, probe);
  return probe;
}

function clampDim(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

async function supportsPtyHost(
  filePath: string,
  customProbe?: (binPath: string) => boolean | Promise<boolean>,
): Promise<boolean> {
  if (!isExecutableFile(filePath)) return false;
  if (customProbe) return await customProbe(filePath);
  return defaultProbeBinarySupportsPtyHost(filePath);
}

async function resolveBinaryFromEnvOrDisk(
  customProbe?: (binPath: string) => boolean | Promise<boolean>,
): Promise<string | null> {
  const backendPref = process.env.IMCODES_SHELL_BACKEND?.trim().toLowerCase();
  if (backendPref === 'tmux') return null;

  const explicitBin = process.env.IMCODES_EDGE_BIN?.trim();
  if (explicitBin) {
    const resolved = resolve(explicitBin);
    return (await supportsPtyHost(resolved, customProbe)) ? resolved : null;
  }

  // Keep existing Vitest unit tests that mock tmux.js on their tmux mock path unless
  // explicitly opted in via IMCODES_EDGE_BIN or IMCODES_SHELL_BACKEND=rust-pty.
  if (process.env.VITEST && backendPref !== 'rust-pty') {
    return null;
  }

  const binName = process.platform === 'win32' ? 'imcodes-edge.exe' : 'imcodes-edge';
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const platformKey = getEdgeHelperPlatformKey();
  const candidates: string[] = [];

  if (platformKey) {
    // Compiled layout: dist/src/daemon/rust-pty-host.js -> dist/edge-helper/<platformKey>/<bin>
    candidates.push(
      resolve(moduleDir, '../../edge-helper', platformKey, binName),
      resolve(moduleDir, '../../dist/edge-helper', platformKey, binName),
      resolve(moduleDir, '../edge-helper', platformKey, binName),
    );
  }

  candidates.push(
    resolve(moduleDir, '../../crates/imcodes-edge/target/release', binName),
    resolve(moduleDir, '../../crates/imcodes-edge/target/debug', binName),
    resolve(moduleDir, '../../../crates/imcodes-edge/target/release', binName),
    resolve(moduleDir, '../../../crates/imcodes-edge/target/debug', binName),
    resolve(moduleDir, '../../target/release', binName),
    resolve(moduleDir, '../../target/debug', binName),
    resolve(moduleDir, '../../bin', binName),
    resolve(moduleDir, '../bin', binName),
    imcodesStatePath('bin', binName),
  );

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

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await supportsPtyHost(candidate, customProbe)) return candidate;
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
  private readonly openTimeoutMs: number;
  private readonly closeWaitMs: number;
  private readonly maxPendingStdinBytes: number;
  private readonly probeBinary?: (binPath: string) => boolean | Promise<boolean>;

  private child: ChildProcessWithoutNullStreams | null = null;
  private startingPromise: Promise<void> | null = null;
  private stdoutRemainder = '';
  private shuttingDown = false;
  private nextRequestSeq = 1;
  private nextGenerationSeq = 1;
  private crashTimestamps: number[] = [];
  private autoRestartTimer: ReturnType<typeof setTimeout> | null = null;

  private pendingStdinChunks: PendingStdinChunk[] = [];
  private pendingStdinBytes = 0;
  private stdinDraining = false;
  private drainListenerChild: ChildProcessWithoutNullStreams | null = null;

  private sessions = new Map<string, PtySessionState>();
  private ptyIdToSession = new Map<string, PtySessionState>();
  private closingBySession = new Map<string, Set<string>>();
  private replays = new Map<string, BoundedReplayBuffer>();
  private sessionListeners = new Map<string, {
    dataSubs: Set<(data: Buffer) => void>;
    exitSubs: Set<(info: PtySessionExitInfo) => void>;
  }>();
  private pendingOpens = new Map<string, PendingOpen>();
  private pendingCloses = new Map<string, PendingClose[]>();
  private globalExitListeners = new Set<(info: PtySessionExitInfo) => void>();

  constructor(options: RustPtyHostOptions = {}) {
    this.explicitBinaryPath = options.binaryPath;
    this.disableAutoResolve = Boolean(options.disableAutoResolve);
    this.maxSessions = options.maxSessions ?? RUST_PTY_DEFAULT_MAX_SESSIONS;
    this.replayMaxBytes = options.replayMaxBytes ?? RUST_PTY_REPLAY_MAX_BYTES;
    this.openTimeoutMs = options.openTimeoutMs ?? RUST_PTY_OPEN_TIMEOUT_MS;
    this.closeWaitMs = options.closeWaitMs ?? RUST_PTY_CLOSE_WAIT_MS;
    this.maxPendingStdinBytes = Math.max(1024, options.maxPendingStdinBytes ?? RUST_PTY_STDIN_HIGH_WATER_BYTES);
    this.probeBinary = options.probeBinary;
  }

  async resolveBinary(): Promise<string | null> {
    if (this.explicitBinaryPath !== undefined) {
      if (!this.explicitBinaryPath) return null;
      return (await supportsPtyHost(this.explicitBinaryPath, this.probeBinary)) ? this.explicitBinaryPath : null;
    }
    if (this.disableAutoResolve) return null;
    return resolveBinaryFromEnvOrDisk(this.probeBinary);
  }

  async isAvailable(): Promise<boolean> {
    if (process.env.IMCODES_SHELL_BACKEND?.trim().toLowerCase() === 'tmux') {
      return false;
    }
    return (await this.resolveBinary()) !== null;
  }

  hasSession(sessionName: string): boolean {
    return this.sessions.has(sessionName) || this.closingBySession.has(sessionName);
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

  getSessionPtyId(sessionName: string): string | undefined {
    return this.sessions.get(sessionName)?.ptyId;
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
    if (this.closingBySession.has(sessionName)) {
      throw new Error(`RustPtyHost previous PTY for ${sessionName} is still closing`);
    }
    if (this.sessions.has(sessionName)) {
      await this.closeSession(sessionName, 'reopen');
    }
    if (this.closingBySession.has(sessionName)) {
      throw new Error(`RustPtyHost previous PTY for ${sessionName} is still closing`);
    }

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

    const { ptyId, generation } = this.mintPtyId(sessionName);
    const requestId = `open-${this.nextRequestSeq++}`;
    const state: PtySessionState = {
      sessionName,
      ptyId,
      generation,
      openRequestId: requestId,
      openOutcomeResolved: false,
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
    this.ptyIdToSession.set(ptyId, state);

    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      try {
        await this.ensureStarted();
      } catch (err) {
        this.cleanupPtyState(state);
        throw err;
      }
      if (state.closing || this.sessions.get(sessionName) !== state || this.shuttingDown) {
        throw new Error(`Session ${sessionName} closed before opening completed`);
      }
    }

    return await new Promise<PtySessionMeta>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(ptyId);
        this.markClosing(state);
        if (this.sessions.get(sessionName) === state) {
          this.sessions.delete(sessionName);
        }
        try {
          this.writeFrame({
            type: 'machine.terminal.close',
            terminalId: ptyId,
            reason: 'open_timeout',
          }, { bypassInputCap: true });
        } catch {
          // closingBySession remains armed until exit or host shutdown
        }
        rejectPromise(new Error(`RustPtyHost open timed out for ${sessionName}`));
      }, this.openTimeoutMs);

      this.pendingOpens.set(ptyId, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
        requestId,
      });

      try {
        this.writeFrame({
          type: 'machine.terminal.open',
          terminalId: ptyId,
          requestId,
          cols,
          rows,
          shell,
          args,
          ...(cwd ? { cwd } : {}),
          ...(env && Object.keys(env).length > 0 ? { env } : {}),
        }, { bypassInputCap: true });
      } catch (err) {
        clearTimeout(timer);
        this.pendingOpens.delete(ptyId);
        this.ptyIdToSession.delete(ptyId);
        if (this.sessions.get(sessionName) === state) {
          this.sessions.delete(sessionName);
        }
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendInput(sessionName: string, data: string | Buffer, onBeforeFirstByte?: () => void): void {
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
        terminalId: state.ptyId,
        data: chunk.toString('base64'),
      }, { onBeforeFirstByte: offset === 0 ? onBeforeFirstByte : undefined });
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
      terminalId: state.ptyId,
      cols: boundedCols,
      rows: boundedRows,
    }, { bypassInputCap: true });
  }

  async closeSession(sessionName: string, reason = 'closed'): Promise<void> {
    const targetStates: PtySessionState[] = [];
    const activeState = this.sessions.get(sessionName);
    if (activeState) targetStates.push(activeState);

    const closingIds = this.closingBySession.get(sessionName);
    if (closingIds) {
      for (const ptyId of closingIds) {
        const closingState = this.ptyIdToSession.get(ptyId);
        if (closingState && !targetStates.includes(closingState)) {
          targetStates.push(closingState);
        }
      }
    }

    if (targetStates.length === 0) {
      this.replays.delete(sessionName);
      return;
    }

    for (const state of targetStates) {
      await this.closeSingleGeneration(state, reason);
    }

    if (!this.sessions.has(sessionName) && !this.closingBySession.has(sessionName)) {
      this.replays.delete(sessionName);
    }
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.autoRestartTimer) {
      clearTimeout(this.autoRestartTimer);
      this.autoRestartTimer = null;
    }

    for (const [ptyId, pending] of this.pendingOpens) {
      clearTimeout(pending.timer);
      const state = this.ptyIdToSession.get(ptyId);
      pending.reject(new Error(`RustPtyHost shutting down while opening ${state?.sessionName ?? ptyId}`));
    }
    this.pendingOpens.clear();

    if (this.startingPromise) {
      await this.startingPromise.catch(() => {});
    }

    const child = this.child;
    if (!child) {
      this.clearAllStateAfterChildStop();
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
    this.clearAllStateAfterChildStop();
    this.shuttingDown = false;
  }

  private async closeSingleGeneration(state: PtySessionState, reason: string): Promise<void> {
    this.markClosing(state);

    const pendingOpen = this.pendingOpens.get(state.ptyId);
    if (pendingOpen) {
      clearTimeout(pendingOpen.timer);
      this.pendingOpens.delete(state.ptyId);
      pendingOpen.reject(new Error(`Session ${state.sessionName} closed before opening completed`));
    }

    if (!this.child) {
      this.cleanupPtyState(state);
      return;
    }

    await new Promise<void>((resolveWait, rejectWait) => {
      let settled = false;
      const cleanupWaiter = (entry: PendingClose): void => {
        const list = this.pendingCloses.get(state.ptyId);
        if (!list) return;
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.pendingCloses.delete(state.ptyId);
      };

      const entry: PendingClose = {
        resolve: () => {
          if (settled) return;
          settled = true;
          clearTimeout(entry.timer);
          resolveWait();
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(entry.timer);
          rejectWait(err);
        },
        timer: setTimeout(() => {
          cleanupWaiter(entry);
          if (!settled) {
            settled = true;
            rejectWait(new Error(`RustPtyHost close timed out for ${state.sessionName}`));
          }
        }, this.closeWaitMs),
      };

      const existing = this.pendingCloses.get(state.ptyId) ?? [];
      existing.push(entry);
      this.pendingCloses.set(state.ptyId, existing);

      try {
        this.writeFrame({
          type: 'machine.terminal.close',
          terminalId: state.ptyId,
          reason,
        }, { bypassInputCap: true });
      } catch (err) {
        clearTimeout(entry.timer);
        cleanupWaiter(entry);
        if (!settled) {
          settled = true;
          rejectWait(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  private mintPtyId(sessionName: string): { ptyId: string; generation: number } {
    const generation = this.nextGenerationSeq++;
    const suffix = `__g${generation}`;
    const sanitized = sessionName.replace(/[^A-Za-z0-9._:-]/g, '_');
    const maxPrefix = Math.max(1, RUST_PTY_MAX_ID_LEN - suffix.length);
    const prefix = sanitized.slice(0, maxPrefix) || 'pty';
    return { ptyId: `${prefix}${suffix}`, generation };
  }

  private markClosing(state: PtySessionState): void {
    state.closing = true;
    state.alive = false;
    state.opening = false;
    let set = this.closingBySession.get(state.sessionName);
    if (!set) {
      set = new Set();
      this.closingBySession.set(state.sessionName, set);
    }
    set.add(state.ptyId);
  }

  private cleanupPtyState(state: PtySessionState): void {
    state.alive = false;
    state.opening = false;
    this.ptyIdToSession.delete(state.ptyId);
    const closingSet = this.closingBySession.get(state.sessionName);
    if (closingSet) {
      closingSet.delete(state.ptyId);
      if (closingSet.size === 0) {
        this.closingBySession.delete(state.sessionName);
      }
    }
    if (this.sessions.get(state.sessionName) === state) {
      this.sessions.delete(state.sessionName);
    }
  }

  private clearAllStateAfterChildStop(): void {
    this.stdoutRemainder = '';
    this.pendingStdinChunks = [];
    this.pendingStdinBytes = 0;
    this.stdinDraining = false;
    this.drainListenerChild = null;
    for (const waiters of this.pendingCloses.values()) {
      for (const pending of waiters) {
        clearTimeout(pending.timer);
        pending.resolve();
      }
    }
    this.pendingCloses.clear();
    this.sessions.clear();
    this.ptyIdToSession.clear();
    this.closingBySession.clear();
    this.replays.clear();
  }

  private async ensureStarted(): Promise<void> {
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    if (this.startingPromise) {
      await this.startingPromise;
      return;
    }

    this.startingPromise = (async () => {
      if (this.shuttingDown) {
        throw new Error('RustPtyHost is shutting down');
      }
      if (this.child && !this.child.killed && this.child.exitCode === null) return;

      const binPath = await this.resolveBinary();
      if (this.shuttingDown) {
        throw new Error('RustPtyHost is shutting down');
      }
      if (this.child && !this.child.killed && this.child.exitCode === null) return;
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
      this.pendingStdinChunks = [];
      this.pendingStdinBytes = 0;
      this.stdinDraining = false;
      this.drainListenerChild = null;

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
        this.pendingStdinChunks = [];
        this.pendingStdinBytes = 0;
        this.stdinDraining = false;
        this.drainListenerChild = null;
        this.handleChildExit(code, signal);
      });
    })().finally(() => {
      this.startingPromise = null;
    });

    await this.startingPromise;
  }

  private writeFrame(
    payload: Record<string, unknown>,
    options?: { bypassInputCap?: boolean; onBeforeFirstByte?: () => void },
  ): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.stdin.destroyed || child.stdin.writableEnded) {
      throw new Error('RustPtyHost child process is not running');
    }

    const line = `${JSON.stringify(payload)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    const limit = options?.bypassInputCap
      ? this.maxPendingStdinBytes + RUST_PTY_CONTROL_RESERVE_BYTES
      : this.maxPendingStdinBytes;

    if (this.pendingStdinBytes + bytes > limit) {
      throw new Error('RustPtyHost stdin backpressure queue overflow');
    }

    options?.onBeforeFirstByte?.();

    if (this.stdinDraining || this.pendingStdinChunks.length > 0) {
      this.pendingStdinChunks.push({ line, bytes });
      this.pendingStdinBytes += bytes;
      this.attachStdinDrainListener(child);
      return;
    }

    const ok = child.stdin.write(line);
    if (!ok) {
      this.stdinDraining = true;
      this.attachStdinDrainListener(child);
    }
  }

  private attachStdinDrainListener(child: ChildProcessWithoutNullStreams): void {
    if (this.drainListenerChild === child) return;
    this.drainListenerChild = child;
    child.stdin.on('drain', () => {
      if (this.child !== child) return;
      this.flushPendingStdin(child);
    });
  }

  private flushPendingStdin(child: ChildProcessWithoutNullStreams): void {
    if (this.child !== child || child.exitCode !== null || child.stdin.destroyed || child.stdin.writableEnded) {
      return;
    }

    while (this.pendingStdinChunks.length > 0) {
      const next = this.pendingStdinChunks.shift()!;
      this.pendingStdinBytes = Math.max(0, this.pendingStdinBytes - next.bytes);
      const ok = child.stdin.write(next.line);
      if (!ok) {
        this.stdinDraining = true;
        return;
      }
    }
    this.stdinDraining = false;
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
    const ptyId = typeof msg.terminalId === 'string' ? msg.terminalId : '';
    if (!ptyId) return;

    const state = this.ptyIdToSession.get(ptyId);

    if (type === 'machine.terminal.opened') {
      if (!state) return;
      state.openOutcomeResolved = true;
      if (state.closing || this.sessions.get(state.sessionName) !== state) {
        return;
      }
      state.opening = false;
      state.alive = true;
      if (typeof msg.pid === 'number') state.pid = msg.pid;
      if (typeof msg.shell === 'string' && msg.shell) state.shell = msg.shell;

      const pending = this.pendingOpens.get(ptyId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingOpens.delete(ptyId);
        pending.resolve({
          sessionName: state.sessionName,
          pid: typeof msg.pid === 'number' ? msg.pid : undefined,
          shell: typeof msg.shell === 'string' ? msg.shell : state.shell,
          cols: typeof msg.cols === 'number' ? msg.cols : state.cols,
          rows: typeof msg.rows === 'number' ? msg.rows : state.rows,
          cwd: state.cwd,
          alive: true,
        });
      }
      return;
    }

    if (type === 'machine.terminal.output') {
      if (!state || state.closing || this.sessions.get(state.sessionName) !== state) {
        return;
      }
      const b64 = typeof msg.data === 'string' ? msg.data : '';
      if (!b64) return;
      const raw = Buffer.from(b64, 'base64');
      if (raw.length === 0) return;

      let replay = this.replays.get(state.sessionName);
      if (!replay) {
        replay = new BoundedReplayBuffer(this.replayMaxBytes);
        this.replays.set(state.sessionName, replay);
      }
      replay.push(raw);

      const listeners = this.sessionListeners.get(state.sessionName);
      if (!listeners) return;
      for (const listener of [...listeners.dataSubs]) {
        try {
          listener(raw);
        } catch (err) {
          logger.warn({ sessionName: state.sessionName, err }, 'RustPtyHost output listener error');
        }
      }
      return;
    }

    if (type === 'machine.terminal.exit') {
      if (!state) return;
      state.openOutcomeResolved = true;
      const exitInfo: PtySessionExitInfo = {
        sessionName: state.sessionName,
        ...(typeof msg.exitCode === 'number' ? { exitCode: msg.exitCode } : {}),
        ...(typeof msg.signal === 'string' ? { signal: msg.signal } : {}),
        ...(typeof msg.reason === 'string' ? { reason: msg.reason } : {}),
      };

      const pendingOpen = this.pendingOpens.get(ptyId);
      if (pendingOpen) {
        clearTimeout(pendingOpen.timer);
        this.pendingOpens.delete(ptyId);
        pendingOpen.reject(new Error(`Session ${state.sessionName} exited during open`));
      }

      const waiters = this.pendingCloses.get(ptyId);
      if (waiters) {
        this.pendingCloses.delete(ptyId);
        for (const pendingClose of waiters) {
          pendingClose.resolve();
        }
      }

      const wasClosing = state.closing;
      const wasActiveGeneration = this.sessions.get(state.sessionName) === state;
      this.cleanupPtyState(state);

      if (!wasClosing && wasActiveGeneration) {
        this.notifyExit(state, exitInfo);
      } else if (wasClosing && !this.sessions.has(state.sessionName) && !this.closingBySession.has(state.sessionName)) {
        this.replays.delete(state.sessionName);
      }
      return;
    }

    if (type === 'machine.terminal.error') {
      const code = typeof msg.code === 'string' ? msg.code : 'pty_error';
      const errMsg = typeof msg.message === 'string' ? msg.message : code;
      const reqId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
      if (!state) return;

      const matchesOpenRequest = Boolean(!state.openOutcomeResolved && reqId && state.openRequestId && reqId === state.openRequestId);
      const pending = this.pendingOpens.get(ptyId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingOpens.delete(ptyId);
        state.openOutcomeResolved = true;
        this.cleanupPtyState(state);
        pending.reject(new Error(`${code}: ${errMsg}`));
        return;
      }

      if (state.closing && (matchesOpenRequest || (!state.openOutcomeResolved && code === 'not_found'))) {
        state.openOutcomeResolved = true;
        const waiters = this.pendingCloses.get(ptyId);
        if (waiters) {
          this.pendingCloses.delete(ptyId);
          for (const pendingClose of waiters) {
            pendingClose.resolve();
          }
        }
        this.cleanupPtyState(state);
        if (!this.sessions.has(state.sessionName) && !this.closingBySession.has(state.sessionName)) {
          this.replays.delete(state.sessionName);
        }
        return;
      }

      logger.warn({ sessionName: state.sessionName, ptyId, code, message: errMsg }, 'RustPtyHost terminal error');
    }
  }

  private handleChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    for (const [ptyId, pending] of this.pendingOpens) {
      clearTimeout(pending.timer);
      const state = this.ptyIdToSession.get(ptyId);
      pending.reject(new Error(`imcodes-edge --pty-host exited while opening ${state?.sessionName ?? ptyId}`));
    }
    this.pendingOpens.clear();

    for (const waiters of this.pendingCloses.values()) {
      for (const pending of waiters) {
        clearTimeout(pending.timer);
        pending.resolve();
      }
    }
    this.pendingCloses.clear();

    const crashedSessions: PtySessionState[] = [];
    for (const [, state] of this.sessions) {
      state.alive = false;
      state.opening = false;
      if (!state.closing) crashedSessions.push(state);
    }
    this.sessions.clear();
    this.ptyIdToSession.clear();
    this.closingBySession.clear();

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
    for (const prevState of crashedSessions) {
      const { ptyId, generation } = this.mintPtyId(prevState.sessionName);
      const nextState: PtySessionState = {
        ...prevState,
        ptyId,
        generation,
        opening: true,
        alive: false,
        closing: false,
      };
      this.sessions.set(nextState.sessionName, nextState);
      this.ptyIdToSession.set(ptyId, nextState);
      toReopen.push(nextState);
    }

    if (this.autoRestartTimer) clearTimeout(this.autoRestartTimer);
    this.autoRestartTimer = setTimeout(() => {
      this.autoRestartTimer = null;
      void (async () => {
        if (this.shuttingDown) return;
        try {
          await this.ensureStarted();
        } catch (err) {
          logger.error({ err }, 'RustPtyHost failed to respawn after crash');
          for (const state of toReopen) {
            this.cleanupPtyState(state);
            this.notifyExit(state, {
              sessionName: state.sessionName,
              reason: 'pty_host_respawn_failed',
              hostCrash: true,
            });
          }
          return;
        }
        if (this.shuttingDown) return;

        for (const state of toReopen) {
          if (this.sessions.get(state.sessionName) !== state || state.closing) continue;
        const requestId = `reopen-${this.nextRequestSeq++}`;
        state.openRequestId = requestId;
        state.openOutcomeResolved = false;
        const timer = setTimeout(() => {
          this.pendingOpens.delete(state.ptyId);
          this.markClosing(state);
          if (this.sessions.get(state.sessionName) === state) {
            this.sessions.delete(state.sessionName);
          }
          try {
            this.writeFrame({
              type: 'machine.terminal.close',
              terminalId: state.ptyId,
              reason: 'pty_host_reopen_timeout',
            }, { bypassInputCap: true });
          } catch {
            // ignore
          }
          this.notifyExit(state, {
            sessionName: state.sessionName,
            reason: 'pty_host_reopen_timeout',
            hostCrash: true,
          });
        }, RUST_PTY_OPEN_TIMEOUT_MS);
        this.pendingOpens.set(state.ptyId, {
          requestId,
          timer,
          resolve: () => {},
          reject: () => {
            this.cleanupPtyState(state);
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
            terminalId: state.ptyId,
            requestId,
            cols: state.cols,
            rows: state.rows,
            ...(state.launchSpec.shell ? { shell: state.launchSpec.shell } : {}),
            ...(state.launchSpec.args ? { args: state.launchSpec.args } : {}),
            ...(state.launchSpec.cwd ? { cwd: state.launchSpec.cwd } : {}),
            ...(state.launchSpec.env && Object.keys(state.launchSpec.env).length > 0
              ? { env: state.launchSpec.env }
              : {}),
          }, { bypassInputCap: true });
        } catch {
          clearTimeout(timer);
          this.pendingOpens.delete(state.ptyId);
          this.cleanupPtyState(state);
            this.notifyExit(state, {
              sessionName: state.sessionName,
              reason: 'pty_host_reopen_write_failed',
              hostCrash: true,
            });
          }
        }
      })();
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

/**
 * Resolve the preferred terminal backend for newly launched `shell` / `script` sessions.
 */
export async function resolvePreferredShellBackend(): Promise<'rust-pty' | 'tmux'> {
  return (await rustPtyHost.isAvailable()) ? 'rust-pty' : 'tmux';
}

/**
 * Determine which terminal backend currently owns a live session.
 * Existing/upgraded sessions without `terminalBackend: 'rust-pty'` and not registered in
 * `rustPtyHost` stay on `'tmux'` so daemon upgrades never split-brain surviving tmux sessions.
 */
export function getLiveSessionTerminalBackend(
  sessionName: string,
  record?: Pick<SessionRecord, 'terminalBackend'> | null,
): 'rust-pty' | 'tmux' {
  if (rustPtyHost.hasSession(sessionName)) return 'rust-pty';
  if (record?.terminalBackend === 'rust-pty') return 'rust-pty';
  return 'tmux';
}

export async function usesRustPty(agentType?: string | null): Promise<boolean> {
  return isShellLikeAgentType(agentType) && (await resolvePreferredShellBackend()) === 'rust-pty';
}
