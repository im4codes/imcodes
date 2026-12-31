import { execFileSync, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { Readable } from 'stream';
import { SESSION_RESOURCE_OWNER_ENV } from '../../shared/session-resource-lifecycle.js';
import { synchronizePosixSessionNpmRegistryEnv } from '../../shared/npm-registry.js';
import { attachPipeStdinErrorHandler } from '../util/child-stdin.js';

import {
  weztermNewSession,
  weztermKillSession,
  weztermSessionExists,
  weztermListSessions,
  weztermSendText,
  weztermSendEnter,
  weztermSendTextAndEnterAtomic,
  weztermSendKey,
  weztermCapturePane,
  weztermRespawnPane,
  weztermGetPaneCwd,
  weztermGetPaneId,
  weztermIsPaneAlive,
  weztermGetPanePids,
  weztermCapturePaneVisible,
  weztermResizePane,
  weztermSendRawInput,
  weztermGetPaneSize,
  startWeztermPollingStream,
  registerPane,
} from './wezterm.js';
import { registerTempFile, removeTrackedTempFile } from '../store/temp-file-store.js';
import type { ResolvedWinTargetPlan, WinLaunchSpec } from './win-launch.js';
import { terminalStageTrace } from '../util/terminal-stage-trace.js';
import { shellQuote } from '../util/shell-quote.js';
import {
  execFileOffMain as execFile,
  execFileOffMainIdempotent as execFileRead,
  execWithPreWriteHook,
} from '../util/exec-helper.js';


import {
  detectBackendWith,
  NO_TERMINAL_MULTIPLEXER_ERROR,
  type TerminalBackend,
} from './tmux-backend-detect.js';

// ── Backend detection ───────────────────────────────────────────────────────────

export type { TerminalBackend } from './tmux-backend-detect.js';

/**
 * Error thrown when a tmux-only feature is called on an unsupported backend.
 * Callers can catch this to degrade gracefully.
 */
export class UnsupportedBackendError extends Error {
  public readonly backend: TerminalBackend;
  public readonly feature: string;
  constructor(backend: TerminalBackend, feature: string) {
    super(`Feature "${feature}" is not supported on the "${backend}" backend`);
    this.name = 'UnsupportedBackendError';
    this.backend = backend;
    this.feature = feature;
  }
}

/** The backend for this daemon process. Detected lazily when initially `'none'`. */
export let BACKEND: TerminalBackend = detectBackendWith({ moduleUrl: import.meta.url });

// ── Lazy-load ConPTY module ──────────────────────────────────────────────────────
// Avoids crash when node-pty is not installed (non-Windows setups).
let _conpty: typeof import('./conpty.js') | null = null;
async function conpty() {
  if (!_conpty) _conpty = await import('./conpty.js');
  return _conpty;
}

// ── Backend resolution & guard helpers ───────────────────────────────────────────

function resolveActiveBackend(): TerminalBackend {
  if (BACKEND === 'none') {
    BACKEND = detectBackendWith({ moduleUrl: import.meta.url });
  }
  return BACKEND;
}

function requireMultiplexerBackend(): Exclude<TerminalBackend, 'none'> {
  const backend = resolveActiveBackend();
  if (backend === 'none') {
    throw new Error(NO_TERMINAL_MULTIPLEXER_ERROR);
  }
  return backend;
}

function requireTmux(feature: string): void {
  const backend = requireMultiplexerBackend();
  if (backend !== 'tmux') throw new UnsupportedBackendError(backend, feature);
}

// ── tmux internals (unchanged) ──────────────────────────────────────────────────

/** Ensure tmux server is running. Auto-starts if dead. */
let tmuxServerChecked = false;
let tmuxServerCheckInFlight: Promise<void> | null = null;
function getTmuxErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error ?? '');
  const e = error as { stderr?: unknown; message?: unknown };
  return String(e.stderr || e.message || '');
}

function isRecoverableTmuxServerError(error: unknown): boolean {
  const stderr = getTmuxErrorText(error);
  return (
    stderr.includes('no server running')
    || stderr.includes('No such file or directory')
    || stderr.includes('error connecting')
    || stderr.includes('server exited unexpectedly')
  );
}

/** Definitive "there is no tmux server yet" — safe to lazy-start on demand. */
function isNoTmuxServerRunning(error: unknown): boolean {
  const stderr = getTmuxErrorText(error);
  return stderr.includes('no server running')
    || stderr.includes('No such file or directory');
}

async function tryEnsureTmuxServerOnce(): Promise<void> {
  try {
    await execFile('tmux', ['list-sessions']);
    tmuxServerChecked = true;
    return;
  } catch (e: any) {
    const stderr = getTmuxErrorText(e);
    if (stderr.includes('no sessions') || isNoTmuxServerRunning(e)) {
      // Either the server is up with no sessions, or there is no server yet.
      //
      // GitHub #38: we deliberately do NOT spin up a throwaway `imcodes_init`
      // session to force a server into existence. Starting one session and
      // immediately killing it tears the server back down (tmux exits when its
      // last session dies), so the very next real `tmux new-session` races the
      // teardown and fails with "server exited unexpectedly". Instead we leave
      // the server absent: the first real `new-session` starts it atomically
      // with nothing to race, and every read/query path already treats an
      // absent server as "no sessions".
      tmuxServerChecked = true;
      return;
    }
    // Transient error (socket exists but the server is refusing or mid-restart,
    // e.g. an early-boot systemd ordering race). Let ensureTmuxServer back off
    // and retry rather than assuming the server is permanently gone.
    throw e;
  }
}

/**
 * Ensure tmux server is running. Auto-starts if dead, with exponential
 * backoff retries to handle early-boot races where the socket path or
 * user-level services aren't fully up yet.
 *
 * Historical context: the daemon used to crash-loop at boot when tmux
 * server wasn't ready. The `list-sessions` call threw "error connecting
 * to /tmp/tmux-1000/default", propagated up to `program.parseAsync().catch`,
 * and systemd kept restarting. See /home/dev/.imcodes/daemon.log (pre-fix).
 */
async function ensureTmuxServer(): Promise<void> {
  if (tmuxServerChecked) return;
  if (tmuxServerCheckInFlight) {
    await tmuxServerCheckInFlight;
    return;
  }
  const maxAttempts = 5;
  const delaysMs = [0, 500, 1000, 2000, 4000]; // cumulative: 0, .5s, 1.5s, 3.5s, 7.5s
  tmuxServerCheckInFlight = (async () => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (delaysMs[attempt]) {
        await new Promise((r) => setTimeout(r, delaysMs[attempt]));
      }
      try {
        await tryEnsureTmuxServerOnce();
        return;
      } catch (e) {
        lastErr = e;
        // Only retry for recoverable/transient errors. Non-recoverable
        // (e.g. tmux binary missing) fail fast.
        if (!isRecoverableTmuxServerError(e)) {
          throw e;
        }
      }
    }
    throw lastErr;
  })();
  try {
    await tmuxServerCheckInFlight;
  } finally {
    tmuxServerCheckInFlight = null;
  }
}

/**
 * Identical read-only queries issued while one is already running share its
 * spawn (many windows poll the same `list-sessions` / `display-message` in the
 * same tick). A read joins only while no non-read command has started or
 * finished since the in-flight one began, so read-after-write callers (send
 * keys, then capture the pane) never receive a snapshot taken before their
 * own write.
 */
let tmuxMutationGeneration = 0;
const tmuxReadsInFlight = new Map<string, { generation: number; promise: Promise<string> }>();

function isCoalescableTmuxRead(args: readonly string[]): boolean {
  const command = args[0];
  if (command === 'display-message' || command === 'capture-pane') return args.includes('-p');
  return command === 'list-sessions' || command === 'list-panes';
}

/** Run a tmux command with array args (no shell — safe from injection). */
async function tmuxRun(...args: string[]): Promise<string> {
  return tmuxRunWithHook(args);
}

async function tmuxRunWithHook(args: string[], onBeforeExecute?: () => void): Promise<string> {
  if (!isCoalescableTmuxRead(args)) {
    tmuxMutationGeneration += 1;
    try {
      return await tmuxRunSpawn(args, true, onBeforeExecute);
    } finally {
      tmuxMutationGeneration += 1;
    }
  }
  const key = args.join('\0');
  const shared = tmuxReadsInFlight.get(key);
  if (shared && shared.generation === tmuxMutationGeneration) return shared.promise;
  const entry = { generation: tmuxMutationGeneration, promise: tmuxRunSpawn(args, true, onBeforeExecute) };
  tmuxReadsInFlight.set(key, entry);
  try {
    return await entry.promise;
  } finally {
    if (tmuxReadsInFlight.get(key) === entry) tmuxReadsInFlight.delete(key);
  }
}

async function tmuxRunSpawn(args: string[], trim = true, onBeforeExecute?: () => void): Promise<string> {
  let lastError: unknown;
  // Preserve uncertainty across internal retries: once any attempt spawns (or
  // fails post-spawn/ambiguously), a later ENOENT/ensure failure must not
  // report a proven zero-byte outcome and trigger at-most-once rollback.
  let writeUncertain = false;
  const markUncertain = () => {
    if (!writeUncertain) {
      writeUncertain = true;
      onBeforeExecute?.();
    }
  };
  const attempts = 3;
  for (let attempt = 0; attempt < attempts; attempt++) {
    await ensureTmuxServer();
    try {
      const { stdout } = await execWithPreWriteHook(
        () => (isCoalescableTmuxRead(args) ? execFileRead : execFile)('tmux', args),
        markUncertain,
      );
      return trim ? stdout.trim() : stdout;
    } catch (error) {
      if (!isRecoverableTmuxServerError(error)) throw error;
      lastError = error;
      // tmux exits when the last session dies. Under rapid create/kill loops,
      // a cached "server exists" assumption can race with the server shutting
      // down between commands. Re-prime and retry the original command a few
      // times so CI does not fail on a single tmux-server restart window.
      tmuxServerChecked = false;
      if (attempt < attempts - 1) {
        await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

// ── Raw send primitives (backend-dispatched) ────────────────────────────────────

/** Send text literally to a session (no Enter). Backend-dispatched. */
async function rawSendText(session: string, text: string, onBeforeFirstByte?: () => void): Promise<void> {
  const backend = requireMultiplexerBackend();
  if (backend === 'wezterm') {
    await weztermSendText(session, text, onBeforeFirstByte);
  } else {
    await tmuxRunWithHook(['send-keys', '-t', session, '-l', '--', text], onBeforeFirstByte);
  }
}

/** Send Enter key to a session. Backend-dispatched. */
async function rawSendEnter(session: string): Promise<void> {
  const backend = requireMultiplexerBackend();
  if (backend === 'wezterm') {
    await weztermSendEnter(session);
  } else {
    await tmuxRun('send-keys', '-t', session, 'Enter');
  }
}

// ── Portable exports (backend-dispatched) ───────────────────────────────────────

/**
 * Capture the visible content of a pane (scrollback history).
 * Returns lines as a string array.
 */
export async function capturePane(session: string, lines = 50): Promise<string[]> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptyCapturePane(session, lines);
  }
  if (backend === 'wezterm') return weztermCapturePane(session, lines);
  const raw = await tmuxRun('capture-pane', '-p', '-t', session, '-S', `-${lines}`);
  return raw.split('\n');
}

/**
 * Capture only the currently visible pane with ANSI color codes.
 * Used for terminal streaming — gives exactly the rows the user sees.
 */
export async function capturePaneVisible(session: string): Promise<string> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptyCapturePane(session, 50).join('\n');
  }
  if (backend === 'wezterm') {
    return weztermCapturePaneVisible(session);
  }
  // -J joins wrapped physical rows.  Without it, copying a long URL from a
  // snapshot inserts a space at every visual wrap and the next stream frame
  // starts from a different logical line than xterm's buffer.
  return tmuxRun('capture-pane', '-e', '-J', '-p', '-t', session);
}

/**
 * Everything a browser needs to repaint a pane so that the NEXT raw bytes land
 * where tmux's own screen would put them.
 *
 * The visible text alone is not enough, and treating it as enough was a root
 * cause of the "numbers stop updating / stuck on an old page" reports: after a
 * snapshot the browser's cursor sat at the end of the frame instead of where the
 * application left it, so every cursor-relative update (`\r` + a counter, an
 * echoed keystroke, a status-line redraw) was painted on the wrong row; and a
 * pane showing its ALTERNATE screen (vim, less, htop) was painted into the
 * normal buffer, so leaving the application never restored the shell screen.
 */
export interface PaneScreenSnapshot {
  /** Visible rows with ANSI colours, joined wrapped rows (see capturePaneVisible). */
  visible: string;
  /** 0-based cursor cell of the visible screen. Absent when the backend cannot say. */
  cursor?: { x: number; y: number; visible: boolean };
  /** The pane is currently showing its alternate screen. */
  altScreen?: boolean;
  /** The screen the application will return to when it leaves the alternate screen. */
  normal?: string;
}

let paneScreenSnapshotSeq = 0;

/**
 * Capture the visible pane AND its cursor / alternate-screen state in ONE tmux
 * invocation. tmux executes a `;`-chained command list in a single pass without
 * reading pane output in between, so the text, the cursor and the saved normal
 * screen describe the same instant - separate calls can straddle an update.
 *
 * Output is NOT trimmed: `capture-pane` rows are positional, and trimming the
 * result also removed leading blank rows, shifting every row of a screen whose
 * first rows were empty up by that many.
 *
 * The per-call marker also keeps this read out of the identical-read coalescing
 * above: a snapshot requested NOW must be taken now, not borrowed from a read
 * that started before the request.
 */
export async function capturePaneScreen(session: string): Promise<PaneScreenSnapshot> {
  const backend = requireMultiplexerBackend();
  if (backend !== 'tmux') return { visible: await capturePaneVisible(session) };
  const marker = `@@IMCODES-SCREEN-${process.pid}-${++paneScreenSnapshotSeq}@@`;
  const out = await tmuxRunSpawn([
    'capture-pane', '-e', '-J', '-p', '-t', session,
    ';', 'display-message', '-p', '-t', session, `${marker}#{cursor_x},#{cursor_y},#{cursor_flag},#{alternate_on}`,
    ';', 'capture-pane', '-a', '-q', '-e', '-J', '-p', '-t', session,
  ], false);
  const markerAt = out.indexOf(marker);
  if (markerAt < 0) return { visible: out };
  const visible = out.slice(0, markerAt);
  const afterMarker = out.slice(markerAt + marker.length);
  const newline = afterMarker.indexOf('\n');
  const metaLine = newline < 0 ? afterMarker : afterMarker.slice(0, newline);
  const normal = newline < 0 ? '' : afterMarker.slice(newline + 1);
  const [x, y, cursorFlag, alternateOn] = metaLine.trim().split(',');
  const cursorX = Number(x);
  const cursorY = Number(y);
  const altScreen = alternateOn === '1';
  return {
    visible,
    ...(Number.isInteger(cursorX) && Number.isInteger(cursorY) && cursorX >= 0 && cursorY >= 0
      ? { cursor: { x: cursorX, y: cursorY, visible: cursorFlag !== '0' } }
      : {}),
    altScreen,
    ...(altScreen ? { normal } : {}),
  };
}

/**
 * Capture scrollback history (above the visible area) with ANSI colors.
 * -S -N starts N lines before visible top; -E -1 ends at the line before visible row 0.
 */
export async function capturePaneHistory(session: string, lines = 1000): Promise<string> {
  requireTmux('capturePaneHistory');
  return tmuxRun('capture-pane', '-e', '-J', '-p', '-t', session, '-S', `-${lines}`, '-E', '-1');
}

/**
 * Get the content of the line where the cursor is currently positioned.
 * Useful for detecting if an agent is at an input prompt (cursor on ">" or "›" line).
 */
export async function getCursorLine(session: string): Promise<string> {
  requireTmux('getCursorLine');
  const cursorY = parseInt(await tmuxRun('display-message', '-t', session, '-p', '#{cursor_y}'), 10);
  const lines = (await tmuxRun('capture-pane', '-p', '-t', session)).split('\n');
  return lines[cursorY] ?? '';
}

export interface SendKeysOptions {
  /** @deprecated No longer needed — long text handling is automatic. */
  chunked?: boolean;
  /** Project directory — used to place temp files inside the project for sandboxed agents (Gemini). */
  cwd?: string;
  /** Send keys verbatim (never convert to .imcodes-prompt temp file / "Read and execute all instructions in @..."). */
  verbatim?: boolean;
  /** Invoked immediately before writing the first byte/keystroke to the terminal backend. */
  onBeforeFirstByte?: () => void;
}

/**
 * Paste text into a tmux session via load-buffer + paste-buffer.
 * Safe for arbitrary length text (bypasses tmux command-line length limits).
 */
export async function tmuxPasteBuffer(
  session: string,
  text: string,
  onBeforeFirstByte?: () => void,
): Promise<void> {
  requireTmux('tmuxPasteBuffer');
  await ensureTmuxServer();
  const bufName = `cd_paste_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  await new Promise<void>((resolve, reject) => {
    const proc = spawn('tmux', ['load-buffer', '-b', bufName, '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let settled = false;
    let stderr = '';
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    proc.stderr?.on('data', (d) => { stderr += String(d); });
    proc.on('error', finishReject);
    proc.on('close', (code) => {
      if (code === 0) finishResolve();
      else finishReject(new Error(`tmux load-buffer failed (code ${code}): ${stderr}`));
    });
    attachPipeStdinErrorHandler(proc.stdin, (err) => {
      try { proc.kill?.(); } catch { /* ignore */ }
      finishReject(err);
    });
    proc.stdin.write(text, 'utf-8');
    proc.stdin.end();
  });
  await tmuxRunWithHook(['paste-buffer', '-b', bufName, '-p', '-d', '-t', session], onBeforeFirstByte);
}

/**
 * Send text then Enter to a session.
 *
 * **Default (no cwd)** — for CC and agents that handle bracketed paste:
 * - Short text (≤200, single line): `send-keys -l`
 * - Long text: `load-buffer` + `paste-buffer` (bracketed paste, content sent directly)
 *
 * **With cwd** — for sandboxed agents (Gemini) that can't handle paste-buffer or /tmp:
 * - Write to temp file in project dir, send "read <path>" instruction
 * - 30m auto-cleanup persisted in ~/.imcodes/temp-files.json
 *
 * Always sends Enter after text. Long text gets a 3s safety-net Enter.
 */
export async function sendKeys(session: string, keys: string, opts?: SendKeysOptions): Promise<void> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    const isLong = keys.length > 200 || keys.includes('\n');
    opts?.onBeforeFirstByte?.();
    await c.conptySendText(session, keys);
    // Delay before Enter — small floor so the foreground app has time to
    // consume the preceding text before Enter lands. Old floor was 180ms
    // tuned for slow paste; for typical chat sends 40ms is plenty and the
    // agent's own input debounce handles anything faster.
    const delay = isLong ? 200 : Math.max(40, Math.min(40 + Math.floor(keys.length / 20), 200));
    await new Promise<void>((r) => setTimeout(r, delay));
    await c.conptySendEnter(session);
    // Safety net: delayed Enter for long text only (empty-line Enter is a no-op).
    // Reduced 3s → 1.2s — long enough for the agent to render its prompt, short
    // enough not to interfere with the next message.
    if (isLong && !opts?.verbatim) {
      setTimeout(async () => {
        try { c.conptySendEnter(session); } catch { /* ignore */ }
      }, 1_200);
    }
    return;
  }

  const isLong = keys.length > 200 || keys.includes('\n');

  if (isLong && !opts?.verbatim) {
    // Write to temp file + send read instruction
    // With cwd: file in project dir (Gemini sandbox), without: os.tmpdir() (CC etc.)
    const hash = createHash('md5').update(session + Date.now()).digest('hex').slice(0, 8);
    const fileName = `.imcodes-prompt-${hash}.md`;
    const filePath = opts?.cwd ? path.join(opts.cwd, fileName) : path.join(os.tmpdir(), fileName);
    await fsp.writeFile(filePath, keys, { encoding: 'utf-8', mode: 0o600 });
    const now = Date.now();
    await registerTempFile({
      path: filePath,
      createdAt: now,
      expiresAt: now + (30 * 60_000),
      reason: 'sendKeys',
    });
    const instruction = `Read and execute all instructions in @${filePath}`;
    await rawSendText(session, instruction, opts?.onBeforeFirstByte);
    setTimeout(async () => {
      try { await fsp.unlink(filePath); } catch { /* already deleted */ }
      try { await removeTrackedTempFile(filePath); } catch { /* ignore */ }
    }, 30 * 60_000);
  } else {
    // Short text or verbatim send: deliver keys directly
    if (backend === 'tmux' && (keys.length > 2000 || keys.includes('\n'))) {
      await tmuxPasteBuffer(session, keys, opts?.onBeforeFirstByte);
    } else {
      await rawSendText(session, keys, opts?.onBeforeFirstByte);
    }
  }

  // Delay before Enter — small floor so the foreground app has time to
  // consume the preceding text before Enter lands. Old floor (180ms) was
  // tuned for slow paste; for typical chat sends 40ms is plenty.
  const delay = isLong ? 200 : Math.max(40, Math.min(40 + Math.floor(keys.length / 20), 200));
  await new Promise<void>((r) => setTimeout(r, delay));
  await rawSendEnter(session);

  // Safety net: delayed Enter for long-text sends only (the file-read flow can
  // leave the agent at a partial line). Skipping for short sends — empty-line
  // Enter is harmless for idle agents but accumulates churn during rapid back
  // and forth, and was contributing to perceived latency. 1.2s is enough to
  // clear the agent's input handler.
  if (isLong && !opts?.verbatim) {
    setTimeout(async () => {
      try { await rawSendEnter(session); } catch { /* ignore */ }
    }, 1_200);
  }
}

/** @deprecated Use sendKeys — kept as alias for backward compat. */
export const sendKeysDelayedEnter = sendKeys;

/**
 * Prepare a synchronous private input writer. Any asynchronous backend/module
 * setup happens before the caller performs its final authorization check. The
 * returned closure performs text+Enter without yielding the JS event loop and
 * never writes a temporary prompt file.
 */
export async function preparePrivateInputWriter(session: string): Promise<(text: string) => void> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    return (text: string) => {
      c.conptySendText(session, text);
      c.conptySendEnter(session);
    };
  }
  if (backend === 'wezterm') {
    return (text: string) => weztermSendTextAndEnterAtomic(session, text);
  }
  await ensureTmuxServer();
  return (text: string) => {
    execFileSync('tmux', ['send-keys', '-t', session, '-l', '--', text], { stdio: 'ignore' });
    execFileSync('tmux', ['send-keys', '-t', session, 'Enter'], { stdio: 'ignore' });
  };
}

/** Send raw keys without appending Enter (e.g. for Ctrl-C). */
export async function sendKey(session: string, key: string): Promise<void> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    await c.conptySendKey(session, key);
    return;
  }
  if (backend === 'wezterm') {
    await weztermSendKey(session, key);
  } else {
    await tmuxRun('send-keys', '-t', session, key);
  }
}

export interface NewSessionOptions {
  cwd?: string;
  env?: Record<string, string>;
  winLaunch?: WinLaunchSpec;
  preparedWinTargets?: ResolvedWinTargetPlan;
}

/** Create a new detached session. Throws if it already exists. */
export async function newSession(name: string, command?: string, opts?: NewSessionOptions): Promise<void> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    await c.conptyNewSession(name, command ?? '', opts);
    return;
  }
  if (backend === 'wezterm') {
    // WezTerm: env vars are not natively supported via spawn flags.
    // Build a command string that sets env vars before the actual command.
    let fullCommand = command;
    if (opts?.env && Object.keys(opts.env).length > 0) {
      const isWin = process.platform === 'win32';
      const effectiveEnv = isWin ? opts.env : synchronizePosixSessionNpmRegistryEnv(opts.env);
      const exports = Object.entries(effectiveEnv)
        .map(([k, v]) => isWin ? `set "${k}=${v}"` : `export ${k}=${shellQuote(v)}`)
        .join(isWin ? ' && ' : '; ');
      const sep = isWin ? ' && ' : '; ';
      fullCommand = command ? `${exports}${sep}${command}` : exports;
    }
    const paneId = await weztermNewSession(name, fullCommand, { cwd: opts?.cwd });
    // Persist pane_id to session store — callers (session-manager) call upsertSession
    // with paneId after newSession returns. We register it in wezterm.ts internally.
    // The paneId is available via getPaneId() for the caller to persist.
    void paneId;
    return;
  }

  const args = ['new-session', '-d', '-s', name];
  if (opts?.cwd) args.push('-c', opts.cwd);
  if (opts?.env) {
    const effectiveEnv = synchronizePosixSessionNpmRegistryEnv(opts.env);
    for (const [k, v] of Object.entries(effectiveEnv)) {
      args.push('-e', `${k}=${v}`);
    }
  }
  if (command) args.push('--', command);
  await tmuxRun(...args);
  // Keep the tmux session alive after the process exits so daemon restarts
  // can detect it and reconnect instead of launching a fresh session.
  try {
    await tmuxRun('set-option', '-t', name, 'remain-on-exit', 'on');
  } catch {
    // Non-fatal: session was created but remain-on-exit couldn't be set
  }
}

/** Kill a session by name. Does not throw if it doesn't exist. */
export async function killSession(name: string): Promise<void> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return;
  if (backend === 'conpty') {
    const c = await conpty();
    await c.conptyKillSession(name);
    return;
  }
  if (backend === 'wezterm') {
    await weztermKillSession(name);
    return;
  }
  try {
    await tmuxRun('kill-session', '-t', name);
  } catch {
    // session may not exist
  }
}

/** List all sessions. Returns session names. */
export async function listSessions(): Promise<string[]> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return [];
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptyListSessions();
  }
  if (backend === 'wezterm') return weztermListSessions();
  try {
    const raw = await tmuxRun('list-sessions', '-F', '#{session_name}');
    return raw.split('\n').filter(Boolean);
  } catch (e: any) {
    const err = String(e.stderr || e.message || '');
    if (err.includes('no sessions') || isRecoverableTmuxServerError(e)) return [];
    throw e;
  }
}

/** Check if a session exists. */
export async function sessionExists(name: string): Promise<boolean> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return false;
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptySessionExists(name);
  }
  if (backend === 'wezterm') return weztermSessionExists(name);
  const sessions = await listSessions();
  return sessions.includes(name);
}

/** Check if the pane process in a session is still alive (not dead from remain-on-exit). */
export async function isPaneAlive(name: string): Promise<boolean> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return false;
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptyIsPaneAlive(name);
  }
  if (backend === 'wezterm') return weztermIsPaneAlive(name);
  try {
    const raw = await tmuxRun('list-panes', '-t', name, '-F', '#{pane_dead}');
    return raw.trim() === '0';
  } catch {
    return false;
  }
}

/** Existence and pane liveness for a periodic sweep over many sessions. */
export interface TmuxHealthProbe {
  exists(name: string): Promise<boolean>;
  paneAlive(name: string): Promise<boolean>;
}

/** Per session name: the `pane_dead` values of its current window's panes (what `list-panes -t <name>` reports). */
async function listSessionPaneHealth(): Promise<Map<string, string[]> | null> {
  let raw: string;
  try {
    raw = await tmuxRun('list-panes', '-a', '-F', '#{window_active} #{pane_dead} #{session_name}');
  } catch (e: any) {
    const err = String(e?.stderr || e?.message || '');
    if (err.includes('no sessions') || isRecoverableTmuxServerError(e)) return new Map();
    return null;
  }
  const sessions = new Map<string, string[]>();
  for (const line of raw.split('\n')) {
    const match = /^(\d+) (\d+) (.+)$/.exec(line);
    if (!match) continue;
    const panes = sessions.get(match[3]) ?? [];
    if (match[1] === '1') panes.push(match[2]);
    sessions.set(match[3], panes);
  }
  return sessions;
}

/**
 * One `list-panes -a` per sweep tick answers "does it exist" and "is its pane
 * alive" for every session, instead of a `list-sessions` plus a `list-panes`
 * spawn per session.
 *
 * Only positive answers come from the snapshot. A session the snapshot does
 * not show, or a pane it shows dead, is re-verified with the live per-session
 * query before the caller acts (restart / respawn), so a snapshot that went
 * stale during a long tick can never trigger a spurious relaunch. A snapshot
 * older than `maxAgeMs` is refetched; a failed snapshot falls back to the
 * per-session queries, i.e. the previous behaviour.
 */
export function createTmuxHealthProbe(maxAgeMs = 1_000): TmuxHealthProbe {
  let snapshot: { at: number; sessions: Map<string, string[]> } | null = null;
  let inflight: Promise<Map<string, string[]> | null> | null = null;
  const current = async (): Promise<Map<string, string[]> | null> => {
    if (snapshot && Date.now() - snapshot.at <= maxAgeMs) return snapshot.sessions;
    if (!inflight) {
      inflight = listSessionPaneHealth().then((sessions) => {
        snapshot = sessions ? { at: Date.now(), sessions } : null;
        return sessions;
      }).finally(() => { inflight = null; });
    }
    return inflight;
  };
  return {
    async exists(name) {
      if (resolveActiveBackend() !== 'tmux') return sessionExists(name);
      if ((await current())?.has(name)) return true;
      return sessionExists(name);
    },
    async paneAlive(name) {
      if (resolveActiveBackend() !== 'tmux') return isPaneAlive(name);
      const panes = (await current())?.get(name);
      if (panes && panes.join('\n') === '0') return true;
      return isPaneAlive(name);
    },
  };
}

/**
 * Check whether a concrete pane *target* (e.g. a tmux "%5" pane id) currently
 * resolves to a live pane.
 *
 * Unlike `sessionExists`/`isPaneAlive` (which take a session NAME), this
 * validates a specific paneId. It exists so we can reject a STALE paneId — a
 * migrated `sessions.json` on a fresh box, or one left over after a tmux-server
 * restart, points at a `%N` that no longer exists — BEFORE committing to a
 * pipe-pane reader against a pane that is already gone. Returns false on any
 * lookup error (a transient tmux failure is treated as "not streamable now",
 * exactly as the subsequent `pipe-pane` would have failed anyway).
 */
export async function paneExists(paneTarget: string): Promise<boolean> {
  if (!paneTarget) return false;
  const backend = resolveActiveBackend();
  if (backend === 'none') return false;
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptyIsPaneAlive(paneTarget);
  }
  if (backend === 'wezterm') return weztermIsPaneAlive(paneTarget);
  try {
    const raw = await tmuxRun('display-message', '-p', '-t', paneTarget, '#{pane_id}');
    return raw.trim().length > 0;
  } catch {
    return false;
  }
}

/** Respawn a dead pane (remain-on-exit) with a new command. */
export async function respawnPane(
  name: string,
  command: string,
  opts?: { env?: Record<string, string>; winLaunch?: WinLaunchSpec; preparedWinTargets?: ResolvedWinTargetPlan },
): Promise<void> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    await c.conptyRespawnPane(name, command, opts);
    return;
  }
  if (backend === 'wezterm') {
    await weztermRespawnPane(name, command);
    return;
  }
  let effectiveCommand = command;
  if (opts?.env && Object.keys(opts.env).length > 0 && process.platform !== 'win32') {
    const effectiveEnv = synchronizePosixSessionNpmRegistryEnv(opts.env);
    const exports = Object.entries(effectiveEnv)
      .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
      .join('; ');
    effectiveCommand = `${exports}; ${command}`;
  }
  await tmuxRun('respawn-pane', '-t', name, '-k', effectiveCommand);
}

/** Resize a session window to the given dimensions. */
export async function resizeSession(name: string, cols: number, rows: number): Promise<void> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    c.conptyClearScreenBuffer(name);
    c.conptyResize(name, cols, rows);
    return;
  }
  if (backend === 'wezterm') {
    await weztermResizePane(name, cols, rows);
    return;
  }
  await tmuxRun('resize-window', '-t', name, '-x', String(cols), '-y', String(rows));
}

/** Get the pane size (cols x rows) of a session. */
export async function getPaneSize(session: string): Promise<{ cols: number; rows: number }> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return { cols: 80, rows: 24 };
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptyGetPaneSize(session);
  }
  if (backend === 'wezterm') {
    return weztermGetPaneSize(session);
  }
  try {
    const raw = await tmuxRun('display-message', '-p', '-t', session, '#{pane_width} #{pane_height}');
    const [cols, rows] = raw.split(' ').map(Number);
    return { cols: cols || 80, rows: rows || 24 };
  } catch {
    return { cols: 80, rows: 24 };
  }
}

/** Read the tmux paste buffer (used for CC /copy output). tmux-only. */
export async function showBuffer(): Promise<string> {
  requireTmux('showBuffer');
  return tmuxRun('show-buffer');
}

/** Get the pane ID of the first pane in a session (opaque backend-specific identifier). */
export async function getPaneId(session: string): Promise<string> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return '';
  if (backend === 'conpty') {
    const c = await conpty();
    return String(c.conptyGetPid(session));
  }
  if (backend === 'wezterm') return weztermGetPaneId(session);
  return tmuxRun('display-message', '-p', '-t', session, '#{pane_id}');
}

/**
 * Pane id plus the owning session's creation time -- tmux's own `%N` pane-id
 * counter is scoped to the server and gets REUSED once every other session
 * is gone (a lone kill-session + new-session with the same name routinely
 * reallocates the exact same `%0`). A staleness check that compares only
 * `pane_id` can therefore silently pass for a pane that was actually
 * destroyed and replaced -- session_created (a tmux-native, always-available
 * unix timestamp, no daemon-side env-var injection required) changes on
 * every fresh session even when the pane id coincidentally repeats, so
 * comparing the pair reliably detects "this session was replaced".
 * tmux-only: conpty/wezterm sessions are not recreated under the same
 * session name in the way this guards against.
 */
export async function getPaneIdentity(session: string): Promise<{ paneId: string; sessionCreated: string } | undefined> {
  if (resolveActiveBackend() !== 'tmux') return undefined;
  try {
    // Two separate queries, not one joined by a literal tab/delimiter:
    // tmux's `display-message -p` format engine is a status-line renderer and
    // mangles embedded control characters (an inline tab silently became a
    // stray `_` in testing), so a single combined-format call cannot be
    // parsed back apart reliably.
    const [paneId, sessionCreated] = await Promise.all([
      tmuxRun('display-message', '-p', '-t', session, '#{pane_id}'),
      tmuxRun('display-message', '-p', '-t', session, '#{session_created}'),
    ]);
    const trimmedPaneId = paneId.trim();
    const trimmedSessionCreated = sessionCreated.trim();
    return trimmedPaneId && trimmedSessionCreated ? { paneId: trimmedPaneId, sessionCreated: trimmedSessionCreated } : undefined;
  } catch {
    return undefined;
  }
}

export interface TmuxSessionResourceIdentity {
  paneId: string;
  sessionInstanceId: string;
  runtimeEpoch: string;
  /** Stable only for the lifetime of one tmux server process. */
  serverId?: string;
}

/**
 * Read the live tmux pane and the owner tuple injected when that session was
 * launched. This deliberately bypasses tmuxRun's startup retries: conflict
 * recovery must be a bounded observation and must never hold the resource
 * registry lock while an unhealthy tmux server retries indefinitely.
 */
export async function getTmuxSessionResourceIdentity(
  session: string,
  timeoutMs: number,
): Promise<TmuxSessionResourceIdentity | null | undefined> {
  const backend = resolveActiveBackend();
  if (backend === 'conpty') {
    try {
      const c = await conpty();
      return c.conptyGetSessionResourceIdentity(session);
    } catch {
      return null;
    }
  }
  if (backend !== 'tmux') return null;
  try {
    // tmux does not expose arbitrary pane environment variables as bare
    // format tokens. Read the pane id and the session environment separately;
    // using #{VAR} silently returns an empty string and made every relaunch
    // look like an unknown live owner (the original black-shell regression).
    const readFormat = async (format: string): Promise<string> => {
      const { stdout } = await execFile('tmux', ['display-message', '-p', '-t', session, format], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024,
      });
      return stdout.trim();
    };
    const [paneId, serverPid, serverStart] = await Promise.all([
      readFormat('#{pane_id}'),
      readFormat('#{pid}'),
      readFormat('#{start_time}'),
    ]);
    const readEnv = async (name: string): Promise<string> => {
      const { stdout } = await execFile('tmux', ['show-environment', '-t', session, name], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024,
      });
      return stdout.trimEnd();
    };
    const [instanceLine, epochLine] = await Promise.all([
      readEnv(SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID),
      readEnv(SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH),
    ]);
    const parseEnv = (line: string, name: string): string => line.startsWith(`${name}=`) ? line.slice(name.length + 1) : '';
    const sessionInstanceId = parseEnv(instanceLine, SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID);
    const runtimeEpoch = parseEnv(epochLine, SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH);
    const serverId = serverPid && serverStart ? `${serverPid}:${serverStart}` : undefined;
    return paneId && sessionInstanceId && runtimeEpoch
      ? { paneId, sessionInstanceId, runtimeEpoch, ...(serverId ? { serverId } : {}) }
      : null;
  } catch (error) {
    const output = `${(error as { stderr?: unknown }).stderr ?? ''} ${(error as Error).message ?? ''}`.toLowerCase();
    // tmux's explicit missing-session/pane diagnostics are proof that the
    // old owner is dead.  Timeouts, permission errors, and malformed owner
    // metadata are deliberately reported as unknown (null) so registration
    // cannot steal a live resource during a transient probe failure.
    if (output.includes("can't find session")
      || output.includes("can't find pane")
      || output.includes("can't find window")
      || output.includes('no server running')) return undefined;
    return null;
  }
}

/**
 * Probe a concrete pane handle for stale-owner reclamation. Unlike the
 * identity probe above this also checks the pane process: remain-on-exit
 * keeps a dead tmux pane (and ConPTY keeps an exited entry) addressable by the
 * same name, so a name-only check cannot prove that the old owner is live.
 * `null` is reserved for an inconclusive/foreign live pane and callers must
 * fail closed rather than deleting its registry row.
 */
export async function isTmuxSessionResourceHandleCurrent(
  session: string,
  paneId: string,
  timeoutMs = 2_000,
): Promise<boolean | null> {
  const backend = resolveActiveBackend();
  if (backend === 'conpty') {
    try {
      const c = await conpty();
      if (!c.conptySessionExists(session) || !c.conptyIsPaneAlive(session)) return false;
      const currentPaneId = String(c.conptyGetPid(session));
      if (currentPaneId === paneId) return true;
      // A restart may have already created the successor ConPTY, so the
      // registry's old pane id no longer appears in the live-session map. In
      // that case distinguish a dead old process (safe stale-owner reclaim)
      // from a genuinely live foreign owner (fail closed). Numeric ConPTY
      // pane ids are process ids; an inconclusive/non-numeric id remains null.
      const oldPid = Number.parseInt(paneId, 10);
      if (!Number.isInteger(oldPid) || oldPid <= 0) return null;
      try {
        process.kill(oldPid, 0);
        return null;
      } catch {
        return false;
      }
    } catch {
      return null;
    }
  }
  if (backend !== 'tmux') return null;
  try {
    const identity = await getTmuxSessionResourceIdentity(session, timeoutMs);
    if (identity === undefined) return false;
    if (identity === null || identity.paneId !== paneId) return null;
    const { stdout } = await execFile('tmux', ['list-panes', '-t', session, '-F', '#{pane_dead}'], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024,
    });
    return stdout.trim() === '0';
  } catch {
    return null;
  }
}

/** Get the current working directory of the first pane of a session. */
export async function getPaneCwd(session: string): Promise<string> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return '';
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptyGetPaneCwd(session);
  }
  if (backend === 'wezterm') return weztermGetPaneCwd(session);
  return tmuxRun('display-message', '-p', '-t', session, '#{pane_current_path}');
}

/** Get the start command of the first pane of a session. */
export async function getPaneStartCommand(session: string): Promise<string> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return '';
  if (backend !== 'tmux') throw new UnsupportedBackendError(backend, 'getPaneStartCommand');
  return tmuxRun('display-message', '-p', '-t', session, '#{pane_start_command}');
}

/** Delete the tmux paste buffer (clipboard cleanup after CC /copy). tmux-only. */
export async function deleteBuffer(): Promise<void> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return;
  if (backend !== 'tmux') throw new UnsupportedBackendError(backend, 'deleteBuffer');
  try {
    await tmuxRun('delete-buffer');
  } catch {
    // buffer may not exist
  }
}

/**
 * Get the PIDs of processes running in a session's panes.
 * Backend-dispatched. Replaces direct `tmux list-panes` calls from callers.
 */
export async function getPanePids(name: string): Promise<string[]> {
  const backend = resolveActiveBackend();
  if (backend === 'none') return [];
  if (backend === 'conpty') {
    const c = await conpty();
    return c.conptyGetPanePids(name);
  }
  if (backend === 'wezterm') return weztermGetPanePids(name);
  try {
    const raw = await tmuxRun('list-panes', '-t', name, '-F', '#{pane_pid}');
    return raw.trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Restore the WezTerm name→pane_id mapping from a persisted SessionRecord.
 * Called during daemon startup / session reconcile for WezTerm backend.
 * No-op on tmux backend.
 */
export function restoreWeztermPane(name: string, paneId: string): void {
  if (resolveActiveBackend() === 'wezterm') {
    registerPane(name, paneId);
  }
  // conpty, tmux, and none: no-op
}

// Map xterm.js escape sequences → tmux key names
const XTERM_KEY_MAP: Record<string, string> = {
  '\x1b[A': 'Up',   '\x1b[B': 'Down',
  '\x1b[C': 'Right','\x1b[D': 'Left',
  '\x1bOA': 'Up',   '\x1bOB': 'Down',
  '\x1bOC': 'Right','\x1bOD': 'Left',
  '\x1b[F': 'End',  '\x1b[H': 'Home',
  '\x1bOF': 'End',  '\x1bOH': 'Home',
  '\x1b[1~': 'Home','\x1b[3~': 'DC',
  '\x1b[4~': 'End', '\x1b[5~': 'PPage',
  '\x1b[6~': 'NPage','\x1b[2~': 'IC',
  '\x1b[Z': 'BTab',
  '\r': 'Enter',    '\x7f': 'BSpace',
  '\x1b': 'Escape',
  '\x1bOP': 'F1',   '\x1bOQ': 'F2',
  '\x1bOR': 'F3',   '\x1bOS': 'F4',
  '\x1b[15~': 'F5', '\x1b[17~': 'F6',
  '\x1b[18~': 'F7', '\x1b[19~': 'F8',
  '\x1b[20~': 'F9', '\x1b[21~': 'F10',
  '\x1b[23~': 'F11','\x1b[24~': 'F12',
};

// ── Ctrl+C rate limiting ──────────────────────────────────────────────────────
// Rapid Ctrl+C (>2 within 3s) can kill the session. Track per-session timestamps.
const ctrlCHistory = new Map<string, number[]>();
const CTRL_C_WINDOW_MS = 3000;
const CTRL_C_MAX = 2;

function isCtrlCRateLimited(session: string): boolean {
  const now = Date.now();
  let times = ctrlCHistory.get(session);
  if (!times) {
    times = [];
    ctrlCHistory.set(session, times);
  }
  // Prune old entries
  while (times.length > 0 && now - times[0] > CTRL_C_WINDOW_MS) times.shift();
  if (times.length >= CTRL_C_MAX) return true;
  times.push(now);
  return false;
}

/**
 * Send raw terminal input to a session.
 * Maps xterm escape sequences to tmux key names; literal text uses -l flag.
 * Used for keyboard passthrough from the browser terminal.
 * tmux-only — xterm→tmux key translation is tmux-specific.
 */
export async function sendRawInput(session: string, data: string): Promise<void> {
  const backend = requireMultiplexerBackend();

  // Ctrl+C rate limiting — applies to ALL backends
  if (data.length === 1 && data.charCodeAt(0) === 3) {
    if (isCtrlCRateLimited(session)) return;
  }

  if (backend === 'conpty') {
    const c = await conpty();
    c.conptySendText(session, data);
    terminalStageTrace('conpty_write', session);
    return;
  }

  if (backend === 'wezterm') {
    await weztermSendRawInput(session, data);
    return;
  }

  // Check escape sequence map first
  const tmuxKey = XTERM_KEY_MAP[data];
  if (tmuxKey) {
    await tmuxRun('send-keys', '-t', session, tmuxKey);
    return;
  }

  // Ctrl+A..Z: \x01..\x1a
  if (data.length === 1) {
    const code = data.charCodeAt(0);
    if (code >= 1 && code <= 26) {
      const letter = String.fromCharCode(code + 96);
      await tmuxRun('send-keys', '-t', session, `C-${letter}`);
      return;
    }
  }

  // Unknown escape sequence — skip
  if (data.startsWith('\x1b')) return;

  // Regular printable text — send literally (no shell quoting needed with execFile)
  await tmuxRun('send-keys', '-t', session, '-l', '--', data);
}

// ── pipe-pane streaming (tmux-only) ─────────────────────────────────────────────

/** Validates the FIFO path against strict character whitelist. */
function validateFifoPath(p: string): boolean {
  return /^[A-Za-z0-9/_.\-]+$/.test(p);
}

/** Valid session name pattern for pipe-pane. */
const SESSION_PATTERN = /^deck_([a-z0-9A-Z0-9_\-]+_(brain|w\d+)|sub_[a-z0-9_\-]+)$/;

/** Cached pipe-pane capability (tmux >= 2.6 supports -O). */
let pipePaneCapability: boolean | null = null;


/**
 * Check if tmux supports `pipe-pane -O` (requires tmux >= 2.6).
 * Result is cached after first call. tmux-only.
 */
export async function checkPipePaneCapability(): Promise<boolean> {
  const backend = resolveActiveBackend();
  if (backend === 'conpty') return true;
  if (backend === 'none') return false;
  if (backend !== 'tmux') throw new UnsupportedBackendError(backend, 'checkPipePaneCapability');
  if (pipePaneCapability !== null) return pipePaneCapability;
  try {
    const { stdout } = await execFile('tmux', ['-V']);
    const match = stdout.trim().match(/^tmux\s+(\d+)\.(\d+)/);
    if (match) {
      const major = parseInt(match[1], 10);
      const minor = parseInt(match[2], 10);
      pipePaneCapability = major > 2 || (major === 2 && minor >= 6);
    } else {
      pipePaneCapability = false;
    }
  } catch {
    pipePaneCapability = false;
  }
  return pipePaneCapability;
}

interface PipePaneHandle {
  /** Readable stream delivering raw PTY bytes from the FIFO. */
  stream: Readable;
  cleanup: () => Promise<void>;
}

/** Track active pipe-pane handles: session → handle info for cleanup. */
const activePipes = new Map<string, { paneId: string; fifoPath: string; dir: string; fd: number; stream: Readable; needsManualClose: boolean; catProc?: import('child_process').ChildProcess }>();

/** Destroy a pipe stream and close its fd if needed. */
function destroyPipeStream(stream: Readable, fd: number, needsManualClose: boolean, catProc?: import('child_process').ChildProcess): void {
  stream.destroy();
  if (catProc) {
    try { catProc.kill('SIGTERM'); } catch { /* already gone */ }
  }
  // On macOS with cat subprocess: fd is managed by us (O_WRONLY keepalive), close it.
  // On Linux: net.Socket.destroy() closes the fd internally — calling closeSync again
  // risks closing a reused fd number.
  if (needsManualClose && fd >= 0) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/**
 * Start a `tmux pipe-pane -O` raw PTY stream for a session. tmux-only.
 * Uses a PID-scoped FIFO: O_RDWR on macOS (blocking reads in libuv thread pool),
 * O_RDWR|O_NONBLOCK on Linux (epoll-based non-blocking via net.Socket).
 * Returns a ReadStream and a cleanup function.
 */
export async function startPipePaneStream(session: string, paneId: string): Promise<PipePaneHandle> {
  const backend = requireMultiplexerBackend();
  if (backend === 'conpty') {
    const c = await conpty();
    const { Readable } = await import('stream');
    const readable = new Readable({ read() {}, highWaterMark: 0 });
    const unsub = c.conptySubscribe(session, (data: string) => {
      readable.push(data);
    });
    return {
      stream: readable,
      cleanup: async () => {
        unsub();
        readable.push(null);
      },
    };
  }

  if (backend === 'wezterm') {
    return startWeztermPollingStream(session);
  }

  if (!SESSION_PATTERN.test(session)) {
    throw new Error(`Invalid session name for pipe-pane: ${session}`);
  }

  // ── Hard guard: the target pane MUST exist before we touch the FIFO ─────────
  // Order matters. Below we mkfifo + spawn a `cat` reader and ONLY THEN run
  // `tmux pipe-pane`. If the paneId is stale (a migrated sessions.json on a
  // fresh box, or a cold start before the tmux session is recreated) the
  // pipe-pane writer never attaches — but the reader is already spawned. A
  // FIFO reader with no writer blocks in the kernel (D-state); it ignores
  // SIGTERM/SIGKILL, counts against load, and — because the daemon's own
  // systemd unit uses KillMode=process — survives a daemon restart and BRICKS
  // it (observed on a migrated box: ~12 unkillable `cat` children stalled the
  // restart). Verifying the pane up-front means a dead pane fails fast with
  // NO FIFO and NO reader — the caller's normal rebind path takes over. This
  // is the authoritative fix; callers may also pre-resolve a live pane, but
  // this chokepoint guarantees no reader is ever orphaned.
  if (!(await paneExists(paneId))) {
    throw new Error(`pipe-pane target pane does not exist: ${paneId || '(empty)'} (session ${session})`);
  }

  // Stop any existing pipe for this session
  await stopPipePaneStream(session).catch(() => {});

  // Create PID-scoped temp dir
  const tmpPrefix = path.join(os.tmpdir(), `imcodes-pty-${process.pid}-`);
  const dir = await fsp.mkdtemp(tmpPrefix);
  const fifoPath = path.join(dir, 'stream.fifo');

  if (!validateFifoPath(fifoPath)) {
    await fsp.rmdir(dir).catch(() => {});
    throw new Error(`FIFO path failed character validation: ${fifoPath}`);
  }

  let fd = -1;
  let stream: Readable | null = null;
  let needsManualClose = false;
  let catProc: import('child_process').ChildProcess | undefined;

  try {
    // Create FIFO with 0600 permissions
    await execFile('mkfifo', ['-m', '0600', fifoPath]);

    // Spawn `cat` to read the FIFO — its stdout is a regular pipe that
    // libuv handles natively on all platforms (kqueue + epoll).
    // We keep a write-end fd open (O_RDWR|O_NONBLOCK) to prevent cat from
    // getting EOF when tmux hasn't written yet.
    //
    // Why not net.Socket({ fd }) directly on the FIFO?
    // - macOS: kqueue does not reliably deliver read-ready events for FIFOs.
    // - Linux: net.Socket on a FIFO fd is undocumented (libuv treats it as
    //   UV_NAMED_PIPE by accident). Under load the single 64KB FIFO buffer
    //   fills before the event loop drains it, blocking tmux's pipe-pane
    //   writer and causing visible input lag. The cat subprocess adds a
    //   second 64KB pipe buffer (128KB total) and converts the read into a
    //   well-tested libuv pipe path.
    fd = fs.openSync(fifoPath, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    const cat = spawn('cat', [fifoPath], { stdio: ['ignore', 'pipe', 'ignore'] });
    const catReady = new Promise<void>((resolve, reject) => {
      cat.once('spawn', () => resolve());
      cat.once('error', (err) => reject(err));
    });
    cat.on('error', (err) => {
      if (stream && !stream.destroyed) stream.destroy(err);
    });
    await catReady;
    if (!cat.stdout) {
      throw new Error('pipe-pane cat reader missing stdout pipe');
    }
    stream = cat.stdout;
    needsManualClose = true;
    catProc = cat;

    // Inline cat command — no external script needed
    const cmd = 'cat > ' + shellQuote(fifoPath);

    // Start pipe-pane -O (output only, not existing history)
    await execFile('tmux', ['pipe-pane', '-O', '-t', paneId, cmd]);

    // Startup success: pipe-pane exit 0 + verify stream hasn't errored (setImmediate)
    await new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        // If stream emitted error synchronously before setImmediate, it would have thrown.
        // Check stream.destroyed to detect immediate close.
        if (stream!.destroyed) {
          reject(new Error('Pipe stream closed immediately after pipe-pane start'));
        } else {
          resolve();
        }
      });
    });

    const handle: PipePaneHandle = {
      stream,
      cleanup: async () => {
        const info = activePipes.get(session);
        if (info) {
          activePipes.delete(session);
          await execFile('tmux', ['pipe-pane', '-t', info.paneId]).catch(() => {});
          destroyPipeStream(info.stream, info.fd, info.needsManualClose, info.catProc);
          await fsp.unlink(info.fifoPath).catch(() => {});
          await fsp.rmdir(info.dir).catch(() => {});
        }
      },
    };

    activePipes.set(session, { paneId, fifoPath, dir, fd, stream, needsManualClose, catProc });
    return handle;
  } catch (err) {
    // Rollback: destroy stream + close fd if needed, clean up files
    if (stream) { destroyPipeStream(stream, fd, needsManualClose, catProc); }
    else {
      if (catProc) {
        try { catProc.kill('SIGTERM'); } catch { /* ignore */ }
      }
      if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    }
    await execFile('tmux', ['pipe-pane', '-t', paneId]).catch(() => {});
    await fsp.unlink(fifoPath).catch(() => {});
    await fsp.rmdir(dir).catch(() => {});
    throw err;
  }
}

/**
 * Stop an active pipe-pane stream for a session. tmux-only.
 * No-op if no active stream exists.
 */
export async function stopPipePaneStream(session: string): Promise<void> {
  const backend = resolveActiveBackend();
  // ConPTY: cleanup is handled by startPipePaneStream's cleanup fn; no-op here.
  // None: no multiplexer backend active; no-op without throwing.
  if (backend === 'conpty' || backend === 'none') return;
  if (backend !== 'tmux') throw new UnsupportedBackendError(backend, 'stopPipePaneStream');
  const info = activePipes.get(session);
  if (!info) return;
  activePipes.delete(session);
  await execFile('tmux', ['pipe-pane', '-t', info.paneId]).catch(() => {});
  destroyPipeStream(info.stream, info.fd, info.needsManualClose, info.catProc);
  await fsp.unlink(info.fifoPath).catch(() => {});
  await fsp.rmdir(info.dir).catch(() => {});
}

/** Liveness check: true if a process with `pid` exists (EPERM = alive but not ours). */
function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Clean up FIFO temp dirs (`imcodes-pty-<pid>-<rand>`) left behind by PREVIOUS
 * daemon runs. This used to be scoped to the CURRENT process.pid, so dirs
 * orphaned by an earlier run (especially after an unclean SIGKILL) accumulated
 * in /tmp forever — 12+ per restart. Now we sweep every `imcodes-pty-*` dir
 * whose owning pid is no longer alive; dirs owned by a running process (this
 * daemon, or another live one on the box) are left untouched.
 */
export async function cleanupOrphanFifos(): Promise<void> {
  const backend = resolveActiveBackend();
  if (backend === 'conpty' || backend === 'none') return;
  const tmpDir = os.tmpdir();
  try {
    const entries = await fsp.readdir(tmpDir);
    for (const entry of entries) {
      const match = /^imcodes-pty-(\d+)-/.exec(entry);
      if (!match) continue;
      if (isPidAlive(Number(match[1]))) continue; // owner still running — keep it
      await fsp.rm(path.join(tmpDir, entry), { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    // Best-effort cleanup
  }
}
