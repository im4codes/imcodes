/**
 * Terminal streaming via tmux pipe-pane -O raw PTY stream.
 * Replaces polling capture-pane approach.
 *
 * Per-subscriber flow:
 *   1. capturePaneVisible() → fullFrame snapshot → sent to subscriber
 *   2. startPipePaneStream() → raw PTY bytes forwarded to subscribers
 *
 * Subscribers joining an already-running stream get a snapshot barrier:
 *   - rawBuffer during snapshotPending (up to 256KB, else fail_subscriber)
 *   - flush buffer after snapshot completes
 *
 * Dual-layer idle detection:
 *   - Any raw bytes → reset idle timer → emit session.state(running) if was idle
 *   - No raw bytes for IDLE_THRESHOLD_MS → emit session.state(idle)
 */

import type { Readable } from 'stream';
import { BACKEND, capturePaneScreen, capturePaneVisible, capturePaneHistory, getPaneId, getPaneIdentity, getPaneSize, paneExists, sessionExists, startPipePaneStream, stopPipePaneStream, type PaneScreenSnapshot } from '../agent/tmux.js';
import { isTransportAgent } from '../agent/detect.js';
import { getSession, upsertSession } from '../store/session-store.js';
import { processRawPtyData, resetParser } from './terminal-parser.js';
import { isWatching } from './jsonl-watcher.js';
import { isWatching as isCodexWatching } from './codex-watcher.js';
import logger from '../util/logger.js';
import { terminalStageTrace } from '../util/terminal-stage-trace.js';
import { timelineEmitter } from './timeline-emitter.js';
import { readProcessSharedMachineActivityEpoch } from './shared-machine-authority-context.js';
import { emitSessionInlineError } from './session-error.js';
import type { TerminalDiff, TerminalHistory } from '../shared/transport/terminal.js';
import { TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS } from '../shared/transport/terminal.js';
import { TERMINAL_RAW_HANDOFF_MAX_BYTES } from '../../shared/terminal-limits.js';
import { TERMINAL_CONTROL, TERMINAL_STREAM_RESET_REASON } from '../../shared/terminal-protocol.js';
import { rustPtyHost, usesRustPty } from './rust-pty-host.js';

const IDLE_THRESHOLD_MS = 5_000; // 5s without raw bytes → idle (Stop hook fires immediately; this is fallback)
const MAX_RAW_BUFFER = TERMINAL_RAW_HANDOFF_MAX_BYTES;
const REBIND_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const MAX_REBIND_ATTEMPTS = 5;
const BLANK_BOOTSTRAP_STALL_MS = 1_500;

function shouldSuppressPaneIdInlineError(sessionName: string): boolean {
  const session = getSession(sessionName);
  // Transport sessions never have a tmux pane — suppress the inline error.
  if (session?.runtimeType === 'transport') return true;
  if (typeof session?.agentType === 'string' && isTransportAgent(session.agentType)) return true;
  // Session not yet in the store. Reached here only after startPipe already
  // tried `getPaneId(sessionName)` and got undefined — meaning no tmux pane
  // AND no session record. Two races produce this shape:
  //   (a) Transport launch race: subscribe arrives before
  //       launchTransportSession persists the session record.
  //   (b) Stale subscribe for a session that has been deleted.
  // In both cases, permanently stamping "Terminal stream unavailable: pane
  // id not available. Restart the session to fix." into a newly-created
  // (or vanished) transport session's timeline is misleading. The E2E
  // "mode-aware-terminal-subscribe" path is unaffected: that test's tmux
  // session has a real pane, so `getPaneId` succeeds and execution never
  // reaches the inline-error branch that consults this helper.
  if (!session) return true;
  return false;
}

/** Transport sessions don't have tmux panes; all tmux-backed streamer
 *  operations (snapshot, pipe, rebind) are no-ops for them.
 *  NOTE: returns false for sessions not yet in the store so that genuine
 *  tmux sessions created outside the daemon's session store (e.g. E2E
 *  tests calling `newSession` directly) can still subscribe via the pane
 *  path. Pre-creation race suppression for transport sessions lives in
 *  {@link shouldSuppressPaneIdInlineError}. */
function isTransportSessionName(sessionName: string): boolean {
  const session = getSession(sessionName);
  return session?.runtimeType === 'transport'
    || (typeof session?.agentType === 'string' && isTransportAgent(session.agentType));
}

function stripAnsiForBlankCheck(value: string): string {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function isBlankTerminalSnapshot(value: string): boolean {
  return stripAnsiForBlankCheck(value).trim().length === 0;
}

/** A live ConPTY can be idle with no snapshot/raw bytes yet; do not restart it. */
export function shouldReportBootstrapStall(backend: string, paneAlive: boolean): boolean {
  return backend !== 'conpty' || !paneAlive;
}

/**
 * `getPaneIdentity` is a best-effort, additive staleness signal (see
 * PipeState.sessionCreated) -- never let a rejection, or the function being
 * absent entirely (a test double that mocks only the pre-existing tmux
 * exports), interrupt the bootstrap/pipe-start flow it is called from.
 */
async function safeGetPaneIdentity(sessionName: string): Promise<{ paneId: string; sessionCreated: string } | undefined> {
  try {
    return await getPaneIdentity(sessionName);
  } catch {
    return undefined;
  }
}

export type { TerminalDiff, TerminalHistory } from '../shared/transport/terminal.js';

/** How long a just-broadcast snapshot is treated as current, so a burst of
 *  requests from several browser tabs collapses to one `capture-pane`. Kept
 *  well below human perception so a reused frame is never visibly stale. */
const SNAPSHOT_FRESHNESS_MS = 250;

/**
 * A snapshot request is OWED until a snapshot has been published that is not
 * older than any raw byte already forwarded. When a capture raced live output
 * it is not published (a browser that already applied the newer bytes would be
 * rewound), but the request stays owed and is retried at this spacing.
 *
 * Whether to keep waiting for a CLEAN capture is decided by how long the
 * request has been owed, never by how many attempts were made: under a flood
 * the tmux server is saturated and one `capture-pane` can itself take seconds,
 * so "give up after N attempts" meant N x (capture time) - seven seconds on a
 * CI runner, while the requester discards every byte and sits frozen. Once a
 * request has been owed for SNAPSHOT_FORCE_AFTER_MS the next capture that
 * completes is published even if output raced it (the requester has been
 * discarding every byte since its gap, and a never-quiet stream - `yes`, a log
 * tail - never offers a quiet moment), and a trailing "settle" snapshot then
 * corrects whatever that forced frame missed as soon as the output pauses.
 */
const SNAPSHOT_RETRY_DELAYS_MS = [30, 60, 120, 240, 400] as const;
/** How long a request may wait for a clean capture before a raced one is published anyway. */
const SNAPSHOT_FORCE_AFTER_MS = 1_000;
/** Output must be silent this long before the settle snapshot is taken. */
const SNAPSHOT_SETTLE_QUIET_MS = 200;
const SNAPSHOT_SETTLE_POLL_MS = 100;
/** A resize reflows the pane without necessarily producing output: re-sync once it has stopped changing. */
const RESIZE_SNAPSHOT_DEBOUNCE_MS = 150;

/** Rows of a capture, positional: row i of the screen is entry i. */
function captureRows(text: string, rows: number): string[] {
  const lines = text.split('\n').slice(0, rows);
  while (lines.length < rows) lines.push('');
  return lines;
}

/**
 * Current screen via the richest capture the backend offers. `capturePaneScreen`
 * also reports the cursor and the alternate screen; test doubles (and backends)
 * that only know the visible text fall back to it and produce the old frame.
 */
async function captureScreen(sessionName: string): Promise<PaneScreenSnapshot> {
  let capture: ((session: string) => Promise<PaneScreenSnapshot>) | undefined;
  try {
    capture = capturePaneScreen;
  } catch {
    capture = undefined;
  }
  return capture ? capture(sessionName) : { visible: await capturePaneVisible(sessionName) };
}

/** The full-frame snapshot a browser repaints from, with the state its next raw bytes assume. */
function buildSnapshotDiff(
  sessionName: string,
  size: { cols: number; rows: number },
  screen: PaneScreenSnapshot,
  frameSeq: number,
  snapshotRequested: boolean,
): TerminalDiff {
  const lines = captureRows(screen.visible, size.rows);
  return {
    sessionName,
    timestamp: Date.now(),
    lines: lines.map((l, i) => [i, l] as [number, string]),
    cols: size.cols,
    rows: size.rows,
    frameSeq,
    fullFrame: true,
    snapshotRequested,
    scrolled: false,
    newLineCount: 0,
    ...(screen.cursor
      ? { cursor: { x: Math.min(screen.cursor.x, size.cols), y: Math.min(screen.cursor.y, size.rows - 1), visible: screen.cursor.visible } }
      : {}),
    ...(screen.altScreen
      ? {
        altScreen: true,
        normalLines: captureRows(screen.normal ?? '', size.rows).map((l, i) => [i, l] as [number, string]),
      }
      : {}),
  };
}

export interface StreamSubscriber {
  sessionName: string;
  /** Send a fullFrame snapshot or diff (snapshot uses fullFrame: true). */
  send: (diff: TerminalDiff) => void;
  /** Send raw PTY bytes directly to the terminal renderer. */
  sendRaw?: (data: Buffer) => void;
  /** Send a control message (e.g. terminal.stream_reset). */
  sendControl?: (msg: { type: string; [key: string]: unknown }) => void;
  sendHistory?: (history: TerminalHistory) => void;
  onBootstrapStalled?: (reason: 'blank_snapshot_no_raw' | 'snapshot_failed') => void;
  onError?: (err: Error) => void;
}

interface SubscriberState {
  snapshotPending: boolean;
  rawBuffer: Buffer[];
  /** When each buffered chunk arrived (parallel to `rawBuffer`). */
  rawBufferAt: number[];
  rawBufferBytes: number;
  /**
   * Set when the first-paint capture blew its deadline. A capture that settles
   * afterwards must not publish: the stall re-probe has already repainted with
   * newer content, and a late full frame would rewrite the pane from cursor
   * home and regress it -- the same staleness the re-probe's rawGuardSince
   * barrier prevents.
   */
  firstPaintAbandoned?: boolean;
}

interface PipeState {
  stream: Readable;
  cleanup: () => Promise<void>;
  retryCount: number;
  /** tmux paneId the pipe-pane was attached to. Used by `subscribe()` to
   *  detect "session was killed and re-created with the same name behind
   *  our back" — a real-production scenario when session-manager rebuilds
   *  a session under the same name with a fresh pane, AND a test-isolation
   *  scenario when a test's afterEach kills the tmux session and the next
   *  beforeEach recreates it before the previous pipe's cat subprocess saw
   *  EOF. In both cases the recorded paneId is stale; reusing the pipe
   *  reads from a dead pipe-pane and bytes silently never arrive. */
  paneId?: string;
  /** The owning tmux session's creation time when this pipe was started.
   *  tmux's `%N` pane-id counter is server-scoped and gets REUSED once every
   *  other session is gone — a lone kill+recreate under the same session name
   *  routinely reallocates the exact same paneId, so `paneId` equality alone
   *  cannot detect that staleness. `session_created` changes on every fresh
   *  session even when the paneId coincidentally repeats. */
  sessionCreated?: string;
}

// ── TerminalStreamer ───────────────────────────────────────────────────────────

export class TerminalStreamer {
  /** session → subscriber → state */
  private subscribers = new Map<string, Map<StreamSubscriber, SubscriberState>>();
  private pipes = new Map<string, PipeState>();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per-session "startPipe in flight" lock. `startPipe` is async; between
   *  its `await startPipePaneStream(...)` and its later `this.pipes.set(...)`
   *  assignment there is a window where `this.pipes.has(sessionName)` is
   *  still false. Without this lock two concurrent calls (e.g. two web
   *  subscribes arriving within the same tick after a network flap) both
   *  see "no pipe yet", both spawn their own `cat /tmp/.../stream.fifo`,
   *  and the second one's `pipes.set()` overwrites the first — the first
   *  `cat` is then orphaned. Observed a ~5% orphan rate (10 of 215 pipe
   *  starts) on a leaking production daemon before this guard. */
  private pipeStartLocks = new Set<string>();

  /** Sessions with a `capture-pane` currently running. See `requestSnapshot`. */
  private snapshotInFlight = new Set<string>();
  /** Timestamp until which the last broadcast snapshot is considered current. */
  private snapshotFreshUntil = new Map<string, number>();
  /** Sessions invalidated (resized) while a capture was in flight — each earns
   *  exactly one trailing capture so the new geometry is not lost. */
  private snapshotStaleWhileCapturing = new Set<string>();
  /** When the capture currently running for a session began. A request made
   *  after this instant cannot be answered by that capture. */
  private snapshotInFlightStartedAt = new Map<string, number>();
  /** Requests that arrived after the running capture began: exactly one more
   *  capture follows it. */
  private snapshotRerun = new Set<string>();
  /** When the capture behind the last published snapshot began. It is current
   *  only while no raw byte has been forwarded since. */
  private snapshotFreshStartedAt = new Map<string, number>();
  /** Requests not yet answered by a published snapshot (see SNAPSHOT_RETRY_DELAYS_MS). */
  private snapshotOwed = new Map<string, { attempts: number; since: number }>();
  private snapshotRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private snapshotSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private resizeSnapshotTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Grace period before tearing down a pipe whose subscriber count
   *  dropped to zero. Without it, any browser-side subscriber churn
   *  (component remount, transient WS hiccup, route flip) immediately
   *  stops the pipe-pane stream — and the next subscribe restarts it.
   *  On a dock with N visible sub-sessions a single re-render storm
   *  produces N×2 pipe restart events in a few hundred ms; the user
   *  sees the terminal "freeze for several seconds" while every pipe
   *  spins back up + re-snapshots. The grace timer keeps the pipe
   *  alive across the gap so a re-attaching subscriber attaches to the
   *  SAME live pipe — no restart, no snapshot, no perceived freeze.
   *
   *  30s is comfortably longer than any plausible browser-side
   *  unsubscribe→resubscribe round-trip while still being short
   *  enough that a genuinely-departed user releases tmux capture-pane
   *  / FIFO resources promptly.
   */
  private pipeStopGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private static readonly PIPE_STOP_GRACE_MS = 30_000;

  // Idle detection. NOTE: lastRawAt is only updated for sessions WITHOUT a
  // structured watcher (idle/running is driven by hooks/JSONL for CC/Codex/…),
  // so it is NOT a reliable "any raw arrived" signal. The bootstrap-stall guard
  // must use lastStreamRawAt below, which is bumped on every forwarded byte.
  private lastRawAt = new Map<string, number>();
  // Bumped unconditionally whenever raw bytes are forwarded to subscribers,
  // regardless of structured-watcher state. Used by the bootstrap re-probe to
  // avoid clobbering live output with a stale/blank fullFrame.
  private lastStreamRawAt = new Map<string, number>();
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private idleState = new Map<string, boolean>();

  // Size cache for snapshots (refreshed every 5s)
  private sizeCache = new Map<string, { cols: number; rows: number; ts: number }>();
  private static readonly SIZE_CACHE_MS = 5_000;

  private frameSeqs = new Map<string, number>();

  subscribe(subscriber: StreamSubscriber): () => void {
    const { sessionName } = subscriber;

    // Transport or Rust PTY sessions don't have a tmux pane — every tmux op fails noisily.
    // Return a no-op unsubscribe without registering the subscriber so that
    // `bootstrapSubscriber` (snapshot + pipe-pane start) never runs for them.
    if (isTransportSessionName(sessionName) || rustPtyHost.hasSession(sessionName) || usesRustPty(getSession(sessionName)?.agentType)) {
      logger.debug({ sessionName }, 'Terminal streamer subscribe skipped for non-tmux session');
      return () => { /* no-op */ };
    }

    // Cancel any pending teardown — a new subscriber arrived during the
    // grace window, the existing pipe is still alive, no need to stop +
    // restart. This is the path that turns a re-mount churn into a
    // zero-cost no-op for the user.
    const pendingStop = this.pipeStopGraceTimers.get(sessionName);
    if (pendingStop) {
      clearTimeout(pendingStop);
      this.pipeStopGraceTimers.delete(sessionName);
      logger.debug({ sessionName }, 'pipe-stop grace cancelled — new subscriber attached');
    }

    if (!this.subscribers.has(sessionName)) {
      this.subscribers.set(sessionName, new Map());
    }
    const subs = this.subscribers.get(sessionName)!;
    // Probe pipe health — `handlePipeClose` runs ASYNCHRONOUSLY when the cat
    // subprocess sees EOF (tmux pane killed, pipe-pane dropped). If a
    // subscribe arrives in the race window AFTER the pane died but BEFORE
    // handlePipeClose fired (or for an idempotent restart-after-rename
    // scenario where the pane was replaced under the same session name),
    // `pipes.has(sessionName)` is still true but the underlying stream is
    // destroyed. Treating that as a live pipe results in bootstrap reading
    // from a dead cat → "no bytes ever arrive" symptom. Force a fresh
    // start in that case.
    const existingPipe = this.pipes.get(sessionName);
    const pipeStale = existingPipe !== undefined
      && (existingPipe.stream.destroyed || existingPipe.stream.readableEnded);
    if (pipeStale) {
      this.pipes.delete(sessionName);
      try { existingPipe.stream.destroy(); } catch { /* ignore */ }
      void existingPipe.cleanup().catch(() => { /* best-effort */ });
      logger.debug({ sessionName }, 'subscribe: stale pipe detected, forcing fresh start');
    }
    const hasPipe = !pipeStale && this.pipes.has(sessionName);

    const subState: SubscriberState = {
      // If pipe already running, buffer raw bytes until snapshot delivered
      snapshotPending: hasPipe,
      rawBuffer: [],
      rawBufferAt: [],
      rawBufferBytes: 0,
      firstPaintAbandoned: false,
    };
    subs.set(subscriber, subState);

    // Async: take snapshot then start pipe (for first subscriber) or flush buffer
    void this.bootstrapSubscriber(sessionName, subscriber, subState, hasPipe);

    return () => this.unsubscribe(subscriber);
  }

  private async bootstrapSubscriber(
    sessionName: string,
    subscriber: StreamSubscriber,
    subState: SubscriberState,
    hasPipe: boolean,
  ): Promise<void> {
    // Stale-pipe check (production + test): if we believed `hasPipe` was
    // true based on the synchronous map check in subscribe(), verify the
    // recorded paneId still matches tmux's current paneId for this
    // session. Mismatch means the pane was destroyed and re-created
    // under the same session name (real prod cases: session-manager
    // restart, container respawn; test case: afterEach kills tmux,
    // beforeEach recreates with same name). The old pipe-pane attaches
    // to the dead pane and silently delivers no bytes — bootstrap would
    // sit forever with snapshotPending=true. Force a fresh restart so
    // the new subscriber gets a working pipe.
    if (hasPipe && BACKEND !== 'conpty' && BACKEND !== 'wezterm') {
      const existingPipe = this.pipes.get(sessionName);
      const recordedPaneId = existingPipe?.paneId;
      const recordedSessionCreated = existingPipe?.sessionCreated;
      // A live probe of BOTH signals together, rather than the sync
      // session-store paneId alone: tmux's `%N` pane-id counter is
      // server-scoped and gets REUSED once every other session is gone, so a
      // lone kill+recreate under the same session name routinely reallocates
      // the exact same paneId. `session_created` changes on every fresh
      // session even when the paneId coincidentally repeats, so comparing
      // the pair (when both sides have it) catches that case too.
      const currentIdentity = await safeGetPaneIdentity(sessionName);
      const currentPaneId = currentIdentity?.paneId ?? getSession(sessionName)?.paneId;
      const paneIdChanged = !!(recordedPaneId && currentPaneId && recordedPaneId !== currentPaneId);
      const sessionReplaced = !!(recordedSessionCreated && currentIdentity?.sessionCreated
        && recordedSessionCreated !== currentIdentity.sessionCreated);
      if (paneIdChanged || sessionReplaced) {
        logger.info({ sessionName, recordedPaneId, currentPaneId, sessionReplaced }, 'subscribe: pane changed under us, restarting pipe');
        if (existingPipe) {
          this.pipes.delete(sessionName);
          try { existingPipe.stream.destroy(); } catch { /* ignore */ }
          void existingPipe.cleanup().catch(() => { /* best-effort */ });
          try { await stopPipePaneStream(sessionName); } catch { /* best-effort */ }
        }
        // Drop snapshotPending — we'll get a fresh snapshot through the
        // startPipe path below with the new pipe.
        subState.snapshotPending = false;
        // Drain any buffered raw bytes from the stale pipe — they're
        // garbage from the dead pane, would corrupt the new screen state.
        subState.rawBuffer = [];
        subState.rawBufferAt = [];
        subState.rawBufferBytes = 0;
        // Treat as fresh subscriber — bootstrap will fall through to the
        // `if (!hasPipe)` branch at the end of this function.
        hasPipe = false;
      }
    }

    // 0. First subscriber: attach the raw stream BEFORE the snapshot is taken.
    //    The snapshot used to come first and the pipe was started afterwards, so
    //    whatever the pane printed between the capture and the pipe attaching
    //    (tens of milliseconds) existed in neither: the browser showed the older
    //    screen until some later byte repainted it - for good if the output
    //    stopped there. Attached first, those bytes are buffered (the barrier a
    //    joining subscriber already has) and replayed after the frame; the
    //    pre-capture ones are dropped from the replay because the frame contains
    //    them. Bounded, so a wedged `pipe-pane` start cannot block first paint.
    let pipeStartAttempted = false;
    if (!hasPipe && this.subscribers.get(sessionName)?.has(subscriber)) {
      subState.snapshotPending = true;
      pipeStartAttempted = true;
      let pipeStartDeadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.startPipe(sessionName, 0).finally(() => { if (pipeStartDeadline !== undefined) clearTimeout(pipeStartDeadline); }),
        new Promise<void>((resolve) => { pipeStartDeadline = setTimeout(resolve, BLANK_BOOTSTRAP_STALL_MS); }),
      ]);
    }

    // 1. Take snapshot. A thrown capture (e.g. tmux "can't find pane") is NOT a
    //    blank snapshot; it is treated as 'failed' so the deadline re-probe
    //    below can decide between repaint and restart.
    // Bounded first paint.
    //
    // `tmuxRun` uses execFile with no timeout, so a wedged `capture-pane`
    // settles neither way. Both the `snapshotPending = false` release and the
    // stall-watch arming below sit after this await, so an unbounded wait left
    // the subscriber buffering raw silently forever -- a blank pane that
    // reopening the window could not fix, because the pipe still existed and
    // every new subscriber wedged identically. Only a daemon restart cleared it.
    //
    // This is NOT a longer timeout or a retry: it converts an unbounded wait
    // into the 'failed' outcome the existing deadline re-probe already handles,
    // which repaints a live pane and restarts a genuinely dead one.
    //
    // SCOPE, stated plainly: the bound is on the CONSUMER, not the child. A
    // wedged `tmux capture-pane` process is not killed here and may still be
    // running; execFile owns that lifetime. What this guarantees is that the
    // daemon never waits on it unboundedly and never spawns captures in a loop
    // because of it -- bootstrap issues at most one capture plus one re-probe
    // capture, then reports through the existing stall path.
    let firstPaintDeadline: ReturnType<typeof setTimeout> | undefined;
    const captureStartedAt = Date.now();
    const firstSnapshot = await Promise.race([
      this.captureAndSendSnapshot(sessionName, subscriber).finally(() => {
        // Clear the deadline as soon as the capture settles. Leaving it armed
        // would let an orphan timer flip firstPaintAbandoned on a subscriber
        // whose first paint SUCCEEDED, poisoning healthy state 1.5s later --
        // the same class of latent wedge this whole fix exists to remove.
        if (firstPaintDeadline !== undefined) clearTimeout(firstPaintDeadline);
      }),
      new Promise<'failed'>((resolve) => {
        firstPaintDeadline = setTimeout(() => {
          const liveState = this.subscribers.get(sessionName)?.get(subscriber);
          if (liveState) liveState.firstPaintAbandoned = true;
          resolve('failed');
        }, BLANK_BOOTSTRAP_STALL_MS);
      }),
    ]);
    const snapshotWasBlank = firstSnapshot === 'blank';
    const snapshotFailed = firstSnapshot === 'failed';

    // ConPTY: replay raw screen buffer after snapshot for accurate terminal state
    if (BACKEND === 'conpty') {
      try {
        const { conptyGetScreenBuffer } = await import('../agent/conpty.js');
        const screen = conptyGetScreenBuffer(sessionName);
        if (screen && this.subscribers.get(sessionName)?.has(subscriber)) {
          try { subscriber.sendRaw?.(Buffer.from(screen)); } catch { /* ignore */ }
        }
      } catch { /* conpty not available */ }
    }

    // 2. Flush buffered raw bytes immediately after snapshot — never block live
    //    PTY forwarding for history capture (which can be slow under load).
    subState.snapshotPending = false;
    // Bytes that arrived BEFORE the capture began are already part of the frame
    // that was just published; replaying them on top of it applies them twice
    // (duplicated appended lines, an echoed key typed twice) - which is what
    // switching to a session that is busy printing used to show. Only bytes
    // from the capture window onward can be newer than the frame. A frame that
    // was not published (capture failed or blew its deadline) reflects nothing,
    // so then everything buffered is replayed.
    const snapshotPublished = firstSnapshot === 'sent' || firstSnapshot === 'blank';
    for (let i = 0; i < subState.rawBuffer.length; i += 1) {
      if (!this.subscribers.get(sessionName)?.has(subscriber)) break;
      if (snapshotPublished && (subState.rawBufferAt[i] ?? Number.POSITIVE_INFINITY) < captureStartedAt) continue;
      try { subscriber.sendRaw?.(subState.rawBuffer[i]!); } catch { /* ignore */ }
    }
    subState.rawBuffer = [];
    subState.rawBufferAt = [];
    subState.rawBufferBytes = 0;

    // 3. Send scrollback history asynchronously (best-effort, never blocks raw stream)
    if (subscriber.sendHistory) {
      void (async () => {
        try {
          const historyContent = await capturePaneHistory(sessionName);
          if (historyContent && this.subscribers.get(sessionName)?.has(subscriber)) {
            subscriber.sendHistory!({ sessionName, content: historyContent });
          }
        } catch { /* best-effort */ }
      })();
    }

    // 4. Start pipe if this was the first subscriber. startPipe never rejects for
    //    a dead pane — it swallows startPipePaneStream failures internally and
    //    schedules a rebind (or returns on a missing paneId). So detect "no live
    //    pipe was registered" instead of relying on a throw, and let the deadline
    //    re-probe below decide whether that means a genuinely-gone pane.
    const bootstrapWatchStartedAt = Date.now();
    let pipeStartFailed = false;
    if (!hasPipe && this.subscribers.get(sessionName)?.has(subscriber)) {
      if (!pipeStartAttempted) await this.startPipe(sessionName, 0);
      pipeStartFailed = BACKEND !== 'conpty'
        && !isTransportSessionName(sessionName)
        && !this.pipes.has(sessionName);
    }

    // Arm a bounded bootstrap watch whenever the first paint was blank, the
    // capture threw, or no live pipe came up. Arming is deliberately liberal:
    // the authority is the deadline RE-PROBE, not this initial guess. That
    // fixes two failure modes at once:
    //   - transient capture/pipe error on a live idle shell → re-probe succeeds
    //     → repaint and DO NOT restart (never cost a healthy shell its state).
    //   - genuinely-gone pane → re-probe still fails → restart shell/script.
    if (
      (snapshotWasBlank || snapshotFailed || pipeStartFailed)
      && subscriber.onBootstrapStalled
      && this.subscribers.get(sessionName)?.has(subscriber)
    ) {
      setTimeout(() => {
        void (async () => {
          if (!this.subscribers.get(sessionName)?.has(subscriber)) return;
          if ((this.lastStreamRawAt.get(sessionName) ?? 0) >= bootstrapWatchStartedAt) return;
          // Re-probe: a live pane repaints and cancels the restart; only a
          // still-failing capture proves the pane is genuinely gone. Pass the
          // watch start as the raw guard so a byte arriving during the async
          // capture suppresses the now-stale frame instead of clobbering it
          // (at this point lastStreamRawAt is known < bootstrapWatchStartedAt).
          // Bounded here too. The re-probe is the RECOVERY path, so if it awaits
          // the same wedged capture it inherits the identical unbounded wait and
          // the stall signal is never delivered -- the first-paint bound alone
          // would move the hang one level down instead of removing it.
          let probeDeadline: ReturnType<typeof setTimeout> | undefined;
          const probe = await Promise.race([
            this.captureAndSendSnapshot(sessionName, subscriber, bootstrapWatchStartedAt)
              .finally(() => { if (probeDeadline !== undefined) clearTimeout(probeDeadline); }),
            new Promise<'failed'>((resolve) => {
              probeDeadline = setTimeout(() => resolve('failed'), BLANK_BOOTSTRAP_STALL_MS);
            }),
          ]);
          if (probe === 'sent') return;
          if (!this.subscribers.get(sessionName)?.has(subscriber)) return;
          if ((this.lastStreamRawAt.get(sessionName) ?? 0) >= bootstrapWatchStartedAt) return;
          // ConPTY has no tmux capture-pane readiness signal.  An idle but
          // healthy cmd.exe can legitimately have a blank screen buffer while
          // its PTY is alive; treating that as a dead pane caused the
          // blank_snapshot_no_raw restart loop observed on Windows.  The raw
          // stream is already attached, so a live ConPTY is sufficient proof
          // that bootstrap succeeded.
          if (BACKEND === 'conpty') {
            try {
              const { conptyIsPaneAlive } = await import('../agent/conpty.js');
              if (!shouldReportBootstrapStall(BACKEND, conptyIsPaneAlive(sessionName))) return;
            } catch { /* fall through to the existing recovery signal */ }
          }
          subscriber.onBootstrapStalled?.(probe === 'failed' ? 'snapshot_failed' : 'blank_snapshot_no_raw');
        })();
      }, BLANK_BOOTSTRAP_STALL_MS);
    }
  }

  /**
   * Capture the visible pane and push it to a subscriber as a full-frame
   * snapshot. Returns 'sent' (live, non-blank), 'blank' (live but empty), or
   * 'failed' (capture threw, e.g. tmux "can't find pane"). Used both for the
   * first paint on subscribe and for the bootstrap-stall deadline re-probe.
   */
  private async captureAndSendSnapshot(
    sessionName: string,
    subscriber: StreamSubscriber,
    rawGuardSince?: number,
  ): Promise<'sent' | 'blank' | 'failed'> {
    try {
      const size = await this.getSize(sessionName);
      const screen = await captureScreen(sessionName);
      const blank = isBlankTerminalSnapshot(screen.visible);
      // Deadline re-probe has no snapshot barrier (unlike the first paint, which
      // buffers raw via subState.snapshotPending). If live raw bytes arrived
      // while we were awaiting the capture, they are NEWER than this frame and
      // were already forwarded to the subscriber; emitting a stale fullFrame now
      // would overwrite them and regress the screen. The raw itself proves the
      // pane is alive, so report 'sent' without sending the frame.
      if (rawGuardSince !== undefined && (this.lastStreamRawAt.get(sessionName) ?? 0) >= rawGuardSince) {
        return 'sent';
      }
      const diff = buildSnapshotDiff(sessionName, size, screen, this.nextFrameSeq(sessionName), false);

      const liveState = this.subscribers.get(sessionName)?.get(subscriber);
      if (!liveState) return blank ? 'blank' : 'sent';
      // A capture that came back after its deadline is stale by definition.
      if (rawGuardSince === undefined && liveState.firstPaintAbandoned) return blank ? 'blank' : 'sent';
      subscriber.send(diff);
      return blank ? 'blank' : 'sent';
    } catch (err) {
      logger.warn({ sessionName, err }, 'Snapshot failed during subscribe');
      // Continue — raw stream may still recover state
      return 'failed';
    }
  }

  unsubscribe(subscriber: StreamSubscriber): void {
    const { sessionName } = subscriber;
    const subs = this.subscribers.get(sessionName);
    if (!subs) return;

    subs.delete(subscriber);

    if (subs.size === 0) {
      this.scheduleGracedStop(sessionName);
    }
  }

  /**
   * Schedule a graced pipe teardown when the subscriber count for a session
   * dropped to zero. If a new subscriber attaches within the grace window
   * (`subscribe()` cancels the timer), the existing pipe stays alive and the
   * re-attach is a no-op — no pipe-pane stop+start, no snapshot, no
   * perceptible "freeze". Used by both `unsubscribe()` (the user path) and
   * `removeSubscriber()` (the internal overflow / error path).
   */
  private scheduleGracedStop(sessionName: string): void {
    const existingTimer = this.pipeStopGraceTimers.get(sessionName);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      this.pipeStopGraceTimers.delete(sessionName);
      // Re-check: a subscriber may have attached during the grace window
      // (and not yet left). Only tear down if subs are still 0.
      const currentSubs = this.subscribers.get(sessionName);
      if (!currentSubs || currentSubs.size > 0) return;
      this.subscribers.delete(sessionName);
      // No subscribers left — drop snapshot coalescing state so a session that
      // comes back later is not gated by a stale freshness window.
      this.clearSnapshotCoalescing(sessionName);
      void this.stopPipe(sessionName);
      this.clearIdleTimer(sessionName);
      this.lastRawAt.delete(sessionName);
      this.lastStreamRawAt.delete(sessionName);
      this.idleState.delete(sessionName);
      this.sizeCache.delete(sessionName);
      this.frameSeqs.delete(sessionName);
      resetParser(sessionName);
    }, TerminalStreamer.PIPE_STOP_GRACE_MS);
    this.pipeStopGraceTimers.set(sessionName, timer);
    logger.debug({ sessionName, graceMs: TerminalStreamer.PIPE_STOP_GRACE_MS }, 'pipe-stop scheduled with grace');
  }

  /**
   * Request an on-demand snapshot for all subscribers of a session.
   *
   * COALESCED, and deliberately so. Every browser tab that has this session
   * open asks for a snapshot on reconnect — and each tab asks more than once,
   * because `SessionPane` / `SubSessionWindow` each render a `TerminalView`
   * that also asks. Ungoverned, each of those requests forked its own
   * `capture-pane`, and the resulting full frame is broadcast to EVERY
   * subscriber of the session, so the delivered bytes grew with
   * (requests x subscribers). After a lock/sleep, when every tab reconnects at
   * once, that is a subscription storm.
   *
   * Two gates, and BOTH are needed:
   *  - in-flight: a capture already running absorbs later requests;
   *  - freshness: a capture that finished microseconds ago is reused. Without
   *    this, a client that spaces its requests out (the client staggers them)
   *    would see "nothing in flight" every single time — a local capture-pane
   *    finishes far faster than the stagger — and re-capture on every request.
   *
   * The snapshot is authoritative for the whole session (tmux keeps ONE size
   * per session; `SubscriberState` carries no per-subscriber dimensions), so a
   * single capture broadcast once is correct for every subscriber.
   */
  requestSnapshot(sessionName: string): void {
    // Transport or Rust PTY sessions have no tmux pane — snapshot requests are no-ops.
    if (isTransportSessionName(sessionName) || rustPtyHost.hasSession(sessionName) || usesRustPty(getSession(sessionName)?.agentType)) return;
    const subs = this.subscribers.get(sessionName);
    if (!subs || subs.size === 0) return;

    // The request is OWED until a snapshot no older than the raw already
    // forwarded has been published. "Absorbed by a capture", "reused a recent
    // one" and "discarded because output raced it" used to each answer the
    // request with silence, and the requester - which discards every byte from
    // its gap until a snapshot arrives - stayed on its last picture for good.
    if (!this.snapshotOwed.has(sessionName)) this.snapshotOwed.set(sessionName, { attempts: 0, since: Date.now() });

    const requestedAt = Date.now();
    // Already capturing. That capture answers this request only if it began no
    // later than the request; otherwise it may predate the gap the requester
    // is recovering from, so exactly one more capture follows it.
    if (this.snapshotInFlight.has(sessionName)) {
      if (requestedAt > (this.snapshotInFlightStartedAt.get(sessionName) ?? requestedAt)) {
        this.snapshotRerun.add(sessionName);
      }
      return;
    }
    // A retry is already scheduled for the owed request; it will run shortly.
    if (this.snapshotRetryTimers.has(sessionName)) return;
    // Captured moments ago AND nothing forwarded since: still exact, reuse it
    // instead of forking another capture. Time alone is not enough - raw that
    // arrived after that capture began makes it a stale picture.
    const freshUntil = this.snapshotFreshUntil.get(sessionName) ?? 0;
    const freshStartedAt = this.snapshotFreshStartedAt.get(sessionName);
    if (Date.now() < freshUntil
      && freshStartedAt !== undefined
      && (this.lastStreamRawAt.get(sessionName) ?? 0) < freshStartedAt) {
      this.snapshotOwed.delete(sessionName);
      return;
    }
    this.runSnapshot(sessionName, false);
  }

  /**
   * Take one snapshot and publish it when it is safe to.
   *
   * Safe means no raw byte was forwarded since the capture began: a browser
   * that already applied those bytes would be rewound by an older frame (the
   * bootstrap re-probe guards the same hazard). `force` publishes anyway - used
   * after the clean attempts ran out and for the settle capture's last word.
   */
  private runSnapshot(sessionName: string, force: boolean, settle = false): void {
    this.snapshotInFlight.add(sessionName);
    const startedAt = Date.now();
    this.snapshotInFlightStartedAt.set(sessionName, startedAt);
    void (async () => {
      let published = false;
      let raced = false;
      try {
        const size = await this.getSize(sessionName);
        const screen = await captureScreen(sessionName);
        const diff = buildSnapshotDiff(sessionName, size, screen, this.nextFrameSeq(sessionName), true);
        raced = (this.lastStreamRawAt.get(sessionName) ?? 0) >= startedAt;
        // Judged at COMPLETION: a capture that began inside the deadline and ran
        // past it is exactly the slow-tmux case, and must not be thrown away.
        const owedSince = this.snapshotOwed.get(sessionName)?.since;
        const overdue = owedSince !== undefined && Date.now() - owedSince >= SNAPSHOT_FORCE_AFTER_MS;
        if (!raced || force || overdue) {
          for (const [sub] of this.subscribers.get(sessionName) ?? []) {
            try { sub.send(diff); } catch { /* ignore */ }
          }
          published = true;
        }

        // ConPTY: ring buffer snapshot is approximate (no cursor/ANSI state).
        // Replay recent raw PTY output so xterm.js can render the real screen.
        if (BACKEND === 'conpty' && published) {
          try {
            const { conptyGetScreenBuffer } = await import('../agent/conpty.js');
            const buffered = conptyGetScreenBuffer(sessionName);
            if (buffered) {
              const buf = Buffer.from(buffered);
              for (const [sub] of this.subscribers.get(sessionName) ?? []) {
                try { sub.sendRaw?.(buf); } catch { /* ignore */ }
              }
            }
          } catch { /* conpty not available */ }
        }

        timelineEmitter.emit(sessionName, 'terminal.snapshot', { lines: diff.lines.map(([, l]) => l), cols: size.cols, rows: size.rows });
        // Only a SUCCESSFUL, published capture earns a freshness window. A
        // failure - or a frame withheld because output raced it - must not
        // suppress the next attempt.
        if (published && !raced) {
          this.snapshotFreshUntil.set(sessionName, Date.now() + SNAPSHOT_FRESHNESS_MS);
          this.snapshotFreshStartedAt.set(sessionName, startedAt);
        }
      } catch (err) {
        logger.warn({ sessionName, err }, 'requestSnapshot failed');
        // A failed capture is not retried here (that would spawn captures in a
        // loop against a dead pane); the browser's resync watchdog asks again.
        this.snapshotOwed.delete(sessionName);
      } finally {
        // Released in `finally` so a rejected capture cannot wedge the session
        // into "permanently in flight" — that would turn one failure into a
        // terminal that never refreshes again.
        this.snapshotInFlight.delete(sessionName);
        this.snapshotInFlightStartedAt.delete(sessionName);
        const hasSubscribers = (this.subscribers.get(sessionName)?.size ?? 0) > 0;
        if (published && !raced) this.snapshotOwed.delete(sessionName);
        // A resize (or anything else) that landed WHILE the capture was running
        // invalidated it: the frame just broadcast may describe the old
        // geometry. Drop the freshness window and run exactly one more capture
        // — bounded, because this flag is cleared before re-entering.
        if (this.snapshotStaleWhileCapturing.delete(sessionName)) {
          this.snapshotFreshUntil.delete(sessionName);
          this.snapshotFreshStartedAt.delete(sessionName);
          this.snapshotRerun.delete(sessionName);
          if (hasSubscribers) this.requestSnapshot(sessionName);
        } else if (this.snapshotRerun.delete(sessionName) && hasSubscribers) {
          // A request arrived after this capture began: answer it with a newer one.
          this.runSnapshot(sessionName, false);
        } else if (published && raced) {
          // Forced past a race: correct what that frame missed once output pauses.
          this.snapshotOwed.delete(sessionName);
          this.scheduleSettleSnapshot(sessionName);
        } else if (settle && raced && !published && hasSubscribers) {
          // Output resumed while the settle capture ran: wait for the next pause.
          this.scheduleSettleSnapshot(sessionName);
        } else if (!published && hasSubscribers && this.snapshotOwed.has(sessionName)) {
          this.scheduleSnapshotRetry(sessionName);
        }
      }
    })();
  }

  /** Retry an owed snapshot that raced live output, then force it (see SNAPSHOT_RETRY_DELAYS_MS). */
  private scheduleSnapshotRetry(sessionName: string): void {
    if (this.snapshotRetryTimers.has(sessionName)) return;
    const owed = this.snapshotOwed.get(sessionName);
    if (!owed) return;
    const attempt = owed.attempts;
    owed.attempts += 1;
    const delay = SNAPSHOT_RETRY_DELAYS_MS[Math.min(attempt, SNAPSHOT_RETRY_DELAYS_MS.length - 1)];
    const timer = setTimeout(() => {
      this.snapshotRetryTimers.delete(sessionName);
      if ((this.subscribers.get(sessionName)?.size ?? 0) === 0) { this.snapshotOwed.delete(sessionName); return; }
      if (this.snapshotInFlight.has(sessionName)) { this.scheduleSnapshotRetry(sessionName); return; }
      this.runSnapshot(sessionName, Date.now() - owed.since >= SNAPSHOT_FORCE_AFTER_MS);
    }, delay);
    timer.unref?.();
    this.snapshotRetryTimers.set(sessionName, timer);
  }

  /**
   * Take a snapshot once output has been silent for SNAPSHOT_SETTLE_QUIET_MS.
   * Nothing can race it then, so it is the pane's true final state: whatever a
   * forced mid-burst frame (or any other missed byte) left behind is repainted
   * without the user pressing a key.
   */
  private scheduleSettleSnapshot(sessionName: string): void {
    if (this.snapshotSettleTimers.has(sessionName)) return;
    const poll = (): void => {
      this.snapshotSettleTimers.delete(sessionName);
      if ((this.subscribers.get(sessionName)?.size ?? 0) === 0) return;
      const quietFor = Date.now() - (this.lastStreamRawAt.get(sessionName) ?? 0);
      if (this.snapshotInFlight.has(sessionName) || quietFor < SNAPSHOT_SETTLE_QUIET_MS) {
        const timer = setTimeout(poll, SNAPSHOT_SETTLE_POLL_MS);
        timer.unref?.();
        this.snapshotSettleTimers.set(sessionName, timer);
        return;
      }
      this.runSnapshot(sessionName, false, true);
    };
    const timer = setTimeout(poll, SNAPSHOT_SETTLE_POLL_MS);
    timer.unref?.();
    this.snapshotSettleTimers.set(sessionName, timer);
  }

  /**
   * The pane was resized: tmux reflows its grid and the browser reflows its own,
   * and a shell sitting at its prompt redraws nothing, so the two can disagree
   * until output happens to repaint the affected rows. Re-sync once the
   * geometry has stopped changing (a drag produces a burst of resizes).
   */
  scheduleResizeSnapshot(sessionName: string): void {
    const existing = this.resizeSnapshotTimers.get(sessionName);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.resizeSnapshotTimers.delete(sessionName);
      this.requestSnapshot(sessionName);
    }, RESIZE_SNAPSHOT_DEBOUNCE_MS);
    timer.unref?.();
    this.resizeSnapshotTimers.set(sessionName, timer);
  }

  /** Drop any coalescing state for a session (unsubscribe / teardown). */
  private clearSnapshotCoalescing(sessionName: string): void {
    this.snapshotInFlight.delete(sessionName);
    this.snapshotInFlightStartedAt.delete(sessionName);
    this.snapshotRerun.delete(sessionName);
    this.snapshotFreshUntil.delete(sessionName);
    this.snapshotFreshStartedAt.delete(sessionName);
    this.snapshotStaleWhileCapturing.delete(sessionName);
    this.snapshotOwed.delete(sessionName);
    for (const timers of [this.snapshotRetryTimers, this.snapshotSettleTimers, this.resizeSnapshotTimers]) {
      const timer = timers.get(sessionName);
      if (timer) clearTimeout(timer);
      timers.delete(sessionName);
    }
  }

  /** Invalidate size cache (call after resize events). */
  invalidateSize(sessionName: string): void {
    this.sizeCache.delete(sessionName);
    // The cached snapshot describes the OLD geometry — never serve it as fresh.
    this.snapshotFreshUntil.delete(sessionName);
    this.snapshotFreshStartedAt.delete(sessionName);
    // If a capture is mid-flight it is already reading stale geometry; mark it
    // so exactly one trailing capture runs once it settles.
    if (this.snapshotInFlight.has(sessionName)) {
      this.snapshotStaleWhileCapturing.add(sessionName);
    }
  }

  /** No-op in new design (no polling loop to nudge). Kept for API compat. */
  nudge(_sessionName: string): void {
    // Raw stream is always live — no nudge needed
  }

  /** Called by session-manager when a session restarts with a new pane. */
  async rebindSession(sessionName: string): Promise<void> {
    // Cancel any pending graced stop — rebind is an explicit "reattach
    // pipe to fresh pane" signal that supersedes a passive teardown. If
    // the grace fired AFTER rebind completed, it'd tear down the
    // newly-started pipe.
    const pendingStop = this.pipeStopGraceTimers.get(sessionName);
    if (pendingStop) {
      clearTimeout(pendingStop);
      this.pipeStopGraceTimers.delete(sessionName);
    }
    const subs = this.subscribers.get(sessionName);
    if (!subs || subs.size === 0) return;
    // Transport or Rust PTY sessions don't have a pane to rebind — skip rather than
    // trigger the "paneId not available" error on every relaunch.
    if (isTransportSessionName(sessionName) || rustPtyHost.hasSession(sessionName) || usesRustPty(getSession(sessionName)?.agentType)) return;
    // A restarted pane has a new raw stream and cursor state. Tell every
    // browser to discard the old xterm buffer before the replacement snapshot
    // and raw replay arrive; otherwise post-restart bytes can be attached to a
    // stale stream and the readiness sentinel is never observed.
    for (const [subscriber] of subs) {
      try {
        subscriber.sendControl?.({
          type: TERMINAL_CONTROL.STREAM_RESET,
          session: sessionName,
          reason: TERMINAL_STREAM_RESET_REASON.REBIND,
        });
      } catch { /* best effort; the normal send path handles a dead subscriber */ }
    }
    // Drop parser/cursor state from the old pane before attaching the new raw
    // stream. Otherwise stale timestamps and partial ANSI lines can suppress
    // the bootstrap guard or splice the new prompt into old terminal text.
    resetParser(sessionName);
    this.lastStreamRawAt.delete(sessionName);
    this.lastRawAt.delete(sessionName);
    this.idleState.delete(sessionName);
    this.clearSnapshotCoalescing(sessionName);
    for (const state of subs.values()) {
      // requestSnapshot below sends the replacement snapshot immediately. Do
      // not leave the subscriber in snapshotPending here: unlike the initial
      // bootstrap path, rebind does not run bootstrapSubscriber to release
      // that gate, and subsequent raw bytes would remain buffered forever.
      state.snapshotPending = false;
      state.rawBuffer = [];
      state.rawBufferAt = [];
      state.rawBufferBytes = 0;
      state.firstPaintAbandoned = false;
    }
    await this.stopPipe(sessionName);
    await this.startPipe(sessionName, 0);
    // Re-snapshot all subscribers
    this.requestSnapshot(sessionName);
  }

  async destroyAsync(): Promise<void> {
    const sessionNames = new Set([
      ...this.subscribers.keys(),
      ...this.pipes.keys(),
    ]);
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    for (const timer of this.pipeStopGraceTimers.values()) clearTimeout(timer);
    for (const sessionName of sessionNames) {
      this.clearIdleTimer(sessionName);
    }
    await Promise.all([...sessionNames].map((sessionName) => this.stopPipe(sessionName)));
    this.subscribers.clear();
    this.pipes.clear();
    this.pipeStartLocks.clear();
    this.retryTimers.clear();
    this.pipeStopGraceTimers.clear();
    this.lastRawAt.clear();
    this.lastStreamRawAt.clear();
    this.idleTimers.clear();
    this.idleState.clear();
    this.sizeCache.clear();
    this.frameSeqs.clear();
    // Snapshot coalescing state is per-session bookkeeping, not a resource —
    // but leaving it behind means a rebuilt streamer (or a reused instance)
    // could be gated by a freshness window that outlived its session.
    for (const sessionName of [...this.snapshotOwed.keys(), ...this.snapshotRetryTimers.keys(), ...this.snapshotSettleTimers.keys(), ...this.resizeSnapshotTimers.keys()]) {
      this.clearSnapshotCoalescing(sessionName);
    }
    this.snapshotInFlight.clear();
    this.snapshotInFlightStartedAt.clear();
    this.snapshotRerun.clear();
    this.snapshotFreshUntil.clear();
    this.snapshotFreshStartedAt.clear();
    this.snapshotStaleWhileCapturing.clear();
  }

  destroy(): void {
    void this.destroyAsync();
  }

  // ── Pipe lifecycle ──────────────────────────────────────────────────────────

  private async startPipe(sessionName: string, retryCount: number): Promise<void> {
    // ConPTY doesn't need paneId — it uses session name directly from the in-memory map
    let paneId: string | undefined;
    if (BACKEND !== 'conpty') {
      // Transport sessions (claude-code-sdk, codex-sdk, qwen, …) don't have a
      // tmux pane to pipe. If a stale subscribe path lands here for a transport
      // session, bail out cleanly instead of producing a misleading
      // "paneId not available" error that the session-manager mistakes for a
      // dead pane and tries to restart in a 3-strikes loop.
      if (isTransportSessionName(sessionName)) return;
    }

    // Concurrent-start guard. If a previous `startPipe` for this session
    // has already persisted a pipeState OR is currently awaiting
    // `startPipePaneStream` (lock held), bail — don't race to overwrite.
    // The only caller that legitimately needs a fresh pipe while one is
    // "alive" in the map is `rebindSession`, and that path explicitly
    // calls `stopPipe` first; and `scheduleRebind` only fires after
    // `handlePipeClose` has already removed the dead entry from the map.
    // So reaching this guard with a non-empty state is always a race we
    // should drop.
    if (this.pipes.has(sessionName) || this.pipeStartLocks.has(sessionName)) {
      logger.debug({ sessionName }, 'startPipe: concurrent start skipped');
      return;
    }
    this.pipeStartLocks.add(sessionName);
    try {
    if (BACKEND !== 'conpty') {
      const session = getSession(sessionName);
      paneId = session?.paneId;
      // A STORED paneId can be stale: a migrated sessions.json on a fresh box,
      // or one left over after a tmux-server restart, points at a `%N` that no
      // longer exists. Piping into it would fail downstream and burn rebind
      // attempts. If the stored pane is gone, try to swap in a freshly-resolved
      // live pane (and persist it). We only DROP the stored id when a live one
      // is actually resolvable — if we can't resolve one either (e.g. a
      // transient tmux hiccup), keep the stored id and let startPipePaneStream's
      // own hard guard + the normal rebind path decide. (paneExists never
      // throws — it returns false on any lookup error.)
      if (paneId && !(await paneExists(paneId))) {
        const fetched = getPaneId(sessionName);
        const fresh = fetched != null ? await fetched.catch(() => undefined) : undefined;
        if (fresh && fresh !== paneId) {
          logger.warn({ sessionName, stalePaneId: paneId, paneId: fresh }, 'startPipe: stored paneId is stale — re-resolved live pane');
          paneId = fresh;
          if (session) upsertSession({ ...session, paneId: fresh });
        } else if (!fresh) {
          logger.warn({ sessionName, paneId }, 'startPipe: stored paneId appears stale but no live pane resolved — proceeding (pipe guard will reject if truly gone)');
        }
      }
      if (!paneId) {
        // Fetch paneId from tmux. For transport sessions that were just created
        // and not yet registered in the session store, getPaneId will return
        // undefined and we'll emit the "not available" error (transported sessions
        // that genuinely have no pane are filtered above by
        // isTransportSessionName — this path only fires for unregistered process
        // sessions or sessions created before paneId persistence).
        // For genuine tmux sessions (e.g. E2E test sessions), getPaneId succeeds
        // even when the daemon's session store has no record for them yet.
        const fetched = getPaneId(sessionName);
        paneId = fetched != null ? await fetched.catch(() => undefined) : undefined;
        if (paneId && session) {
          upsertSession({ ...session, paneId });
        }
      }
      if (!paneId) {
        logger.error({ sessionName }, 'Cannot start pipe-pane: paneId not available — restart session to fix');
        if (!shouldSuppressPaneIdInlineError(sessionName)) {
          this.emitSessionStreamError(sessionName, 'Terminal stream unavailable: pane id not available. Restart the session to fix.');
        }
        // Do not remove subscribers: they can still receive on-demand snapshots
        return;
      }
    }

    try {
      const { stream, cleanup } = await startPipePaneStream(sessionName, paneId ?? '');

      // Best-effort: lets the staleness check below catch a same-paneId
      // session replacement (see PipeState.sessionCreated). A failure here
      // (conpty/wezterm, or a transient tmux hiccup) just falls back to the
      // paneId-only comparison that already existed.
      const identity = BACKEND === 'tmux' ? await safeGetPaneIdentity(sessionName) : undefined;

      const pipeState: PipeState = { stream, cleanup, retryCount, paneId, sessionCreated: identity?.sessionCreated };
      this.pipes.set(sessionName, pipeState);

      stream.on('data', (chunk: unknown) => {
        this.onRawData(sessionName, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
      });

      stream.on('error', (err) => {
        logger.warn({ sessionName, err }, 'Pipe stream error');
        this.handlePipeClose(sessionName);
      });

      stream.on('close', () => {
        // Unexpected close (e.g. FIFO fd error)
        if (this.pipes.has(sessionName)) {
          this.handlePipeClose(sessionName);
        }
      });

      logger.info({ sessionName, paneId }, 'Pipe-pane stream started');
    } catch (err) {
      logger.error({ sessionName, err }, 'Failed to start pipe-pane stream');
      if (retryCount < MAX_REBIND_ATTEMPTS) {
        this.scheduleRebind(sessionName, retryCount + 1);
      } else {
        this.errorAllSubscribers(sessionName, err instanceof Error ? err : new Error(String(err)));
      }
    }
    } finally {
      this.pipeStartLocks.delete(sessionName);
    }
  }

  private async stopPipe(sessionName: string): Promise<void> {
    const timer = this.retryTimers.get(sessionName);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(sessionName);
    }

    const pipeState = this.pipes.get(sessionName);
    if (!pipeState) return;
    this.pipes.delete(sessionName);

    pipeState.stream.destroy();
    try { await pipeState.cleanup(); } catch (err) {
      logger.warn({ sessionName, err }, 'Pipe cleanup error');
    }
    try { await stopPipePaneStream(sessionName); } catch { /* best-effort */ }
  }

  private handlePipeClose(sessionName: string): void {
    // Tear down the previous pipeState so the underlying
    // `cat /tmp/.../stream.fifo` subprocess gets reaped and the Node stream
    // stops accumulating buffered data in its internal read queue. Without
    // this, unexpected pipe close (stream `error` / `close`) leaves a
    // dangling FIFO reader that keeps draining data into the daemon with no
    // subscriber consuming it — the readable buffer grows unbounded until
    // OOM. Empirically we saw 10 orphan `cat` processes accumulate and RSS
    // climb ~425MB/min before the daemon crashed.
    const pipeState = this.pipes.get(sessionName);
    this.pipes.delete(sessionName);
    if (pipeState) {
      try { pipeState.stream.destroy(); } catch { /* ignore */ }
      void pipeState.cleanup().catch((err) => {
        logger.warn({ sessionName, err }, 'Pipe cleanup error in handlePipeClose');
      });
      void stopPipePaneStream(sessionName).catch(() => { /* best-effort */ });
    }

    // If still have active subscribers, attempt rebind
    const subs = this.subscribers.get(sessionName);
    if (subs && subs.size > 0) {
      logger.info({ sessionName }, 'Pipe closed unexpectedly — scheduling rebind');
      this.scheduleRebind(sessionName, 0);
    }
  }

  /** Called after a session is newly created to start the pipe for any waiting subscribers. */
  retryPipeIfSubscribers(sessionName: string): void {
    const subs = this.subscribers.get(sessionName);
    if (!subs || subs.size === 0) return;
    if (this.pipes.has(sessionName)) return;
    if (this.retryTimers.has(sessionName)) return;
    void this.startPipe(sessionName, 0);
  }

  private scheduleRebind(sessionName: string, attempt: number): void {
    const delay = REBIND_DELAYS_MS[Math.min(attempt, REBIND_DELAYS_MS.length - 1)];
    const timer = setTimeout(async () => {
      this.retryTimers.delete(sessionName);

      // Check if still have subscribers
      const subs = this.subscribers.get(sessionName);
      if (!subs || subs.size === 0) return;

      if (attempt >= MAX_REBIND_ATTEMPTS) {
        logger.error({ sessionName }, 'Pipe rebind: max retries exceeded');
        this.errorAllSubscribers(sessionName, new Error('Terminal stream unavailable after max retries'));
        return;
      }

      // Check if session still alive
      const alive = await sessionExists(sessionName).catch(() => false);
      if (!alive) {
        // A tmux pane can disappear while the persisted session record is
        // still valid. Keep the subscriber alive and hand recovery to the
        // command handler; removing it here strands the browser with a black
        // terminal and prevents the relaunch path from reattaching input.
        logger.warn({ sessionName }, 'Session gone during pipe rebind; requesting shell recovery');
        const subscribers = this.subscribers.get(sessionName);
        for (const [sub] of subscribers ?? []) {
          try { sub.onBootstrapStalled?.('snapshot_failed'); } catch { /* best effort */ }
        }
        return;
      }

      logger.info({ sessionName, attempt }, 'Rebinding pipe-pane stream');
      await this.startPipe(sessionName, attempt);
    }, delay);

    this.retryTimers.set(sessionName, timer);
  }

  // ── Raw data handling ───────────────────────────────────────────────────────

  private onRawData(sessionName: string, data: Buffer): void {
    terminalStageTrace('frame_dispatch', sessionName);
    const hasStructuredWatcher = isWatching(sessionName) || isCodexWatching(sessionName);

    // Unconditional stream-activity stamp for the bootstrap re-probe guard. Must
    // be set for structured-watcher sessions too (their raw is still forwarded
    // to subscribers below), unlike lastRawAt which is idle-detection-only.
    this.lastStreamRawAt.set(sessionName, Date.now());

    // Idle detection: skip for sessions with a structured watcher (CC/Codex).
    // Those sessions get authoritative idle/running signals via hooks and JSONL events,
    // so raw bytes (cursor blink, prompt redraws) must not cause spurious oscillation.
    if (!hasStructuredWatcher) {
      const wasIdle = this.idleState.get(sessionName) ?? false;
      this.lastRawAt.set(sessionName, Date.now());
      if (wasIdle) {
        this.idleState.set(sessionName, false);
        timelineEmitter.emit(sessionName, 'session.state', { state: 'running' });
        const sess = getSession(sessionName);
        if (sess) upsertSession({ ...sess, state: 'running', updatedAt: Date.now() });
      }
      this.resetIdleTimer(sessionName);
    }

    // Text extraction — skip if a structured watcher is active (higher quality source),
    // or if this is a sub-session (deck_sub_*): sub-sessions always use JSONL or TerminalView,
    // never terminal-parse for chat timeline events. This prevents garbled output during
    // the window between daemon restart and the codex watcher being re-established.
    const isSubSession = sessionName.startsWith('deck_sub_');
    if (!hasStructuredWatcher && !isSubSession) {
      processRawPtyData(sessionName, data);
    }

    // Forward to subscribers
    const subs = this.subscribers.get(sessionName);
    if (!subs) return;

    for (const [sub, state] of subs) {
      if (state.snapshotPending) {
        // Buffer raw bytes while snapshot is pending
        state.rawBuffer.push(data);
        state.rawBufferAt.push(Date.now());
        state.rawBufferBytes += data.length;
        if (state.rawBufferBytes > MAX_RAW_BUFFER) {
          this.failSubscriber(sessionName, sub, state);
        }
      } else {
        try {
          sub.sendRaw?.(data);
        } catch (err) {
          sub.onError?.(err instanceof Error ? err : new Error(String(err)));
          this.removeSubscriber(sessionName, sub);
        }
      }
    }
  }

  private failSubscriber(sessionName: string, sub: StreamSubscriber, state: SubscriberState): void {
    // Overflow is a buffer problem, not a subscription problem. Removing the
    // subscriber made the reset unrecoverable: the client's only reaction to
    // stream_reset is a snapshot request, and requestSnapshot() returns early
    // when the session has no subscribers, so the pane stayed dead until a full
    // socket reconnect. Discard the buffered bytes and stop buffering, but keep
    // the exact subscriber so the reset it receives can actually resync.
    state.rawBuffer = [];
    state.rawBufferAt = [];
    state.rawBufferBytes = 0;
    state.snapshotPending = false;

    // Notify client to reset and resubscribe
    try {
      sub.sendControl?.({ type: TERMINAL_CONTROL.STREAM_RESET, session: sessionName, reason: TERMINAL_STREAM_RESET_REASON.RAW_BUFFER_OVERFLOW });
    } catch {
      sub.onError?.(new Error('raw_buffer_overflow'));
    }
  }

  private removeSubscriber(sessionName: string, sub: StreamSubscriber): void {
    const subs = this.subscribers.get(sessionName);
    if (!subs) return;
    subs.delete(sub);
    if (subs.size === 0) {
      // Same grace path as unsubscribe — a fresh subscriber may attach
      // immediately after an overflow / error removal (the client sees
      // `terminal.stream_reset` and resubscribes). Without grace we'd
      // re-restart the pipe; with grace we keep it alive across the gap.
      this.scheduleGracedStop(sessionName);
    }
  }

  private errorAllSubscribers(sessionName: string, err: Error): void {
    const subs = this.subscribers.get(sessionName);
    if (!subs) return;
    this.emitSessionStreamError(sessionName, err.message);
    for (const [sub] of subs) {
      try { sub.onError?.(err); } catch { /* ignore */ }
    }
    // Fundamentally broken — cancel any pending graced stop and tear down
    // immediately. There's nothing recoverable to keep alive.
    const pendingStop = this.pipeStopGraceTimers.get(sessionName);
    if (pendingStop) {
      clearTimeout(pendingStop);
      this.pipeStopGraceTimers.delete(sessionName);
    }
    this.subscribers.delete(sessionName);
    void this.stopPipe(sessionName);
    this.clearIdleTimer(sessionName);
  }

  private emitSessionStreamError(sessionName: string, message: string): void {
    emitSessionInlineError(sessionName, message);
  }

  // ── Idle detection ──────────────────────────────────────────────────────────

  private resetIdleTimer(sessionName: string): void {
    this.clearIdleTimer(sessionName);
    const idleActivityEpoch = readProcessSharedMachineActivityEpoch(sessionName);
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionName);
      const sess = getSession(sessionName);
      if (sess?.agentType === 'codex' && isCodexWatching(sessionName)) {
        return; // Codex has stronger structured idle signals via JSONL/hook
      }
      if (readProcessSharedMachineActivityEpoch(sessionName) !== idleActivityEpoch) {
        return;
      }
      const currentlyIdle = this.idleState.get(sessionName) ?? false;
      if (!currentlyIdle) {
        this.idleState.set(sessionName, true);
        timelineEmitter.emit(sessionName, 'session.state', { state: 'idle' }, { activityEpoch: idleActivityEpoch });
        if (sess) upsertSession({ ...sess, state: 'idle', updatedAt: Date.now() });
      }
    }, IDLE_THRESHOLD_MS);
    this.idleTimers.set(sessionName, timer);
  }

  private clearIdleTimer(sessionName: string): void {
    const timer = this.idleTimers.get(sessionName);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(sessionName);
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  private async getSize(sessionName: string): Promise<{ cols: number; rows: number }> {
    const cached = this.sizeCache.get(sessionName);
    if (cached && Date.now() - cached.ts < TerminalStreamer.SIZE_CACHE_MS) {
      return { cols: cached.cols, rows: cached.rows };
    }
    try {
      const size = await getPaneSize(sessionName);
      // Both frame builders grow a line array with `while (lines.length < rows)`,
      // and the browser does the same on receipt. A nonsense pane size (parse
      // slip, a resize race, a hostile value) would spin those loops allocating
      // until the process or the tab dies. Clamp once here — the only source of
      // `rows` for every frame — rather than guarding each loop separately.
      const bounded = {
        cols: Number.isFinite(size.cols) ? Math.max(1, Math.min(Math.floor(size.cols), TERMINAL_MAX_COLS)) : 80,
        rows: Number.isFinite(size.rows) ? Math.max(1, Math.min(Math.floor(size.rows), TERMINAL_MAX_ROWS)) : 24,
      };
      this.sizeCache.set(sessionName, { ...bounded, ts: Date.now() });
      return bounded;
    } catch {
      return { cols: 80, rows: 24 };
    }
  }

  private nextFrameSeq(sessionName: string): number {
    const seq = (this.frameSeqs.get(sessionName) ?? 0) + 1;
    this.frameSeqs.set(sessionName, seq);
    return seq;
  }
}

// ── Singleton ─────────────────────────────────────────────────────────────────

export const terminalStreamer = new TerminalStreamer();
