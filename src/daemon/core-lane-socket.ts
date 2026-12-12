import type { Worker } from 'node:worker_threads';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { join } from 'node:path';
import { spawnWorkerWithSafeExecArgv } from '../util/worker-exec-argv.js';

type Kind = 'open' | 'message' | 'error' | 'close';
type Listener = (event: Event & { data?: unknown; message?: string; code?: number; reason?: string }) => void;
export type CoreLanePriority = 'priority' | 'normal';
export type CoreLaneConnectionToken = {
  worker: Worker;
  socketGen: number;
};
export type CoreLaneDiagnostic = {
  code: string;
  detail?: string;
};

export type CoreLaneSocketOptions = {
  auth?: string;
  daemonVersion?: string;
  stallRestartMs?: number;
  heartbeatMs?: number;
  connectTimeoutMs?: number;
  authorizedSessions?: string[];
  inboundInboxPath?: string;
  maxQueueBytes?: number;
  priorityReserveBytes?: number;
  onDiagnostic?: (diagnostic: CoreLaneDiagnostic) => void;
};

const DEFAULT_QUEUE_BYTES = 8 * 1024 * 1024;
const DEFAULT_PRIORITY_RESERVE_BYTES = 1024 * 1024;
const WORKER_RESPAWN_BASE_MS = 250;
const WORKER_RESPAWN_MAX_MS = 30_000;

/** WebSocket-compatible facade. The actual socket and its timers live off-main-thread. */
export class CoreLaneSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = 0;
  bufferedAmount = 0;
  private worker!: Worker;
  private readonly listeners = new Map<Kind, Set<Listener>>();
  private readonly pendingPriority: string[] = [];
  private readonly pendingNormal: string[] = [];
  private pendingPriorityBytes = 0;
  private pendingNormalBytes = 0;
  private readonly maxQueueBytes: number;
  private readonly priorityReserveBytes: number;
  private readonly options: CoreLaneSocketOptions;
  private stopping = false;
  private respawnTimer?: ReturnType<typeof setTimeout>;
  private respawnAttempt = 0;
  private workerFailureHandled = false;
  private activeSocketGen = 0;
  /**
   * Commit requests must survive a worker generation change.  The worker
   * owns the durable inbox, so a commit posted just as that worker exits can
   * otherwise be lost; the next worker then replays the same old command.
   */
  private readonly pendingInboundCommits = new Set<string>();

  constructor(private readonly url: string, options: CoreLaneSocketOptions = {}) {
    this.options = options;
    this.maxQueueBytes = Math.max(64 * 1024, Math.trunc(options.maxQueueBytes ?? DEFAULT_QUEUE_BYTES));
    this.priorityReserveBytes = Math.min(
      this.maxQueueBytes - 1,
      Math.max(1, Math.trunc(options.priorityReserveBytes ?? DEFAULT_PRIORITY_RESERVE_BYTES)),
    );
    this.spawnWorker();
  }

  private spawnWorker(): void {
    if (this.stopping) return;
    const workerFile = 'server-link-worker-bootstrap.mjs';
    const workerOptions: CoreLaneSocketOptions = { ...this.options };
    delete workerOptions.onDiagnostic;
    const worker = spawnWorkerWithSafeExecArgv(new URL(`./${workerFile}`, import.meta.url), {
      // The worker gets the resolved path in its init message: it must not re-derive the state directory from homedir().
      workerData: { url: this.url, ...workerOptions, inboundInboxPath: this.options.inboundInboxPath ?? join(imcodesStateDir(), 'core-lane-inbound.jsonl') },
    });
    this.worker = worker;
    this.workerFailureHandled = false;
    this.readyState = 0;
    this.activeSocketGen = 0;
    worker.on('message', (message: {
      event: Kind | 'drained' | 'reconnecting' | 'liveness_timeout' | 'inbound_committed' | 'worker_diagnostic';
      data?: unknown;
      binary?: boolean;
      message?: string;
      code?: string | number;
      reason?: string;
      bytes?: number;
      inboundId?: string;
      detail?: string;
      socketGen?: number;
    }) => {
      if (worker !== this.worker) return;
      if (message.event === 'worker_diagnostic') {
        this.options.onDiagnostic?.({
          code: typeof message.code === 'string' ? message.code : 'worker_diagnostic',
          ...(typeof message.detail === 'string' ? { detail: message.detail } : {}),
        });
        return;
      }
      if (message.event === 'open') {
        this.readyState = CoreLaneSocket.OPEN;
        this.respawnAttempt = 0;
        this.activeSocketGen = typeof message.socketGen === 'number' && message.socketGen > 0
          ? message.socketGen
          : this.activeSocketGen + 1;
        this.flushPending();
      }
      if (message.event === 'close') {
        this.readyState = CoreLaneSocket.CLOSED;
        this.activeSocketGen = 0;
      }
      if (message.event === 'drained') {
        this.bufferedAmount = Math.max(0, this.bufferedAmount - Number(message.bytes ?? 0));
        return;
      }
      if (message.event === 'inbound_committed') {
        if (typeof message.inboundId === 'string') this.pendingInboundCommits.delete(message.inboundId);
        return;
      }
      const event = Object.assign(new Event(message.event), {
        data: message.binary ? Buffer.from(message.data as ArrayBuffer) : message.data,
        message: message.message,
        code: typeof message.code === 'number' ? message.code : undefined,
        reason: message.reason,
        inboundId: message.inboundId,
      });
      if (message.event === 'liveness_timeout') {
        // Preserve observability without making liveness depend on the main
        // event loop; the worker will terminate and reconnect independently.
        for (const listener of this.listeners.get('error') ?? []) listener(event);
        return;
      }
      for (const listener of this.listeners.get(message.event as Kind) ?? []) listener(event);
      // The daemon calls commitInbound after its synchronous dispatch has
      // installed the command in its idempotency/delivery path. Until then
      // the worker's fsynced inbox will replay it after a crash.

    });
    worker.on('error', (error) => {
      if (worker !== this.worker) return;
      const event = Object.assign(new Event('error'), { message: error.message });
      for (const listener of this.listeners.get('error') ?? []) listener(event);
      this.handleWorkerFailure(worker, 1011, error.message);
    });
    worker.on('exit', (code) => {
      if (worker !== this.worker || this.stopping || code === 0) return;
      this.handleWorkerFailure(worker, 1011, `worker_exit:${code}`);
    });

    // A commit can have been sent to the previous worker immediately before it
    // crashed. Re-send every unconfirmed commit to this generation; the inbox
    // acknowledge operation is idempotent, so a late duplicate is harmless.
    for (const inboundId of this.pendingInboundCommits) {
      worker.postMessage({ type: 'inbound_commit', inboundId });
    }
  }

  private handleWorkerFailure(worker: Worker, code: number, reason: string): void {
    if (this.workerFailureHandled || this.stopping || worker !== this.worker) return;
    this.workerFailureHandled = true;
    this.readyState = CoreLaneSocket.CLOSED;
    this.activeSocketGen = 0;
    const closeEvent = Object.assign(new Event('close'), { code, reason });
    for (const listener of this.listeners.get('close') ?? []) listener(closeEvent);
    if (this.respawnTimer) return;
    const delay = Math.min(WORKER_RESPAWN_MAX_MS, WORKER_RESPAWN_BASE_MS * (2 ** Math.min(this.respawnAttempt++, 7)));
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = undefined;
      this.spawnWorker();
    }, delay);
  }

  private flushPending(): void {
    const pending = [...this.pendingPriority, ...this.pendingNormal];
    this.pendingPriority.length = 0;
    this.pendingNormal.length = 0;
    this.pendingPriorityBytes = 0;
    this.pendingNormalBytes = 0;
    for (const payload of pending) {
      const bytes = Buffer.byteLength(payload);
      this.bufferedAmount += bytes;
      this.worker.postMessage({ type: 'send', payload });
    }
  }

  addEventListener(kind: Kind, listener: Listener): void {
    let listeners = this.listeners.get(kind);
    if (!listeners) this.listeners.set(kind, listeners = new Set());
    listeners.add(listener);
  }

  getConnectionToken(): CoreLaneConnectionToken | null {
    if (this.stopping || this.readyState !== CoreLaneSocket.OPEN || this.activeSocketGen <= 0 || !this.worker) {
      return null;
    }
    return { worker: this.worker, socketGen: this.activeSocketGen };
  }

  private postOpenSend(payload: string | Uint8Array, priority: CoreLanePriority, expectedSocketGen?: number): void {
    const bytes = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength;
    const normalLimit = this.maxQueueBytes - this.priorityReserveBytes;
    const normalCapExceeded = priority === 'normal' && this.bufferedAmount + bytes > normalLimit;
    if (normalCapExceeded || this.bufferedAmount + bytes > this.maxQueueBytes) {
      throw new Error(`core lane ${priority} queue is full`);
    }
    this.bufferedAmount += bytes;
    const msg = expectedSocketGen !== undefined
      ? { type: 'send', payload, expectedSocketGen }
      : { type: 'send', payload };
    if (typeof payload === 'string') this.worker.postMessage(msg);
    else this.worker.postMessage(msg, [payload.buffer as ArrayBuffer]);
  }

  sendIfSameConnection(token: CoreLaneConnectionToken, payload: string | Uint8Array, priority: CoreLanePriority = 'normal'): boolean {
    if (this.stopping || this.readyState !== CoreLaneSocket.OPEN) return false;
    if (this.worker !== token.worker || this.activeSocketGen !== token.socketGen) return false;
    this.postOpenSend(payload, priority, token.socketGen);
    return true;
  }

  send(payload: string | Uint8Array, priority: CoreLanePriority = 'normal'): void {
    const bytes = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength;
    if (typeof payload !== 'string' && this.readyState !== CoreLaneSocket.OPEN) {
      throw new Error('core lane queues only serialized text while reconnecting');
    }
    const normalLimit = this.maxQueueBytes - this.priorityReserveBytes;
    if (this.readyState !== CoreLaneSocket.OPEN) {
      if (priority === 'priority') {
        if (this.pendingPriorityBytes + bytes > this.priorityReserveBytes) throw new Error('core lane priority queue is full');
        this.pendingPriority.push(payload as string);
        this.pendingPriorityBytes += bytes;
      } else {
        if (this.pendingNormalBytes + bytes > normalLimit) throw new Error('core lane normal queue is full');
        this.pendingNormal.push(payload as string);
        this.pendingNormalBytes += bytes;
      }
      return;
    }
    this.postOpenSend(payload, priority);
  }

  updateAuthorizedSessions(sessions: readonly string[]): void {
    if (this.stopping) return;
    this.worker.postMessage({ type: 'sessions', sessions: [...sessions] });
  }

  commitInbound(inboundId: string): void {
    if (!inboundId || this.stopping) return;
    this.pendingInboundCommits.add(inboundId);
    this.worker.postMessage({ type: 'inbound_commit', inboundId });
  }

  updateMainLag(lagMs: number): void {
    this.worker.postMessage({ type: 'lag', lagMs: Math.max(0, Math.trunc(lagMs)) });
  }

  close(code?: number, reason?: string): void {
    this.stopping = true;
    if (this.respawnTimer) clearTimeout(this.respawnTimer);
    this.worker.postMessage({ type: 'close', code, reason });
    this.readyState = CoreLaneSocket.CLOSED;
    void this.worker.terminate();
  }

  terminate(): void {
    this.stopping = true;
    if (this.respawnTimer) clearTimeout(this.respawnTimer);
    this.worker.postMessage({ type: 'terminate' });
    void this.worker.terminate();
    this.readyState = CoreLaneSocket.CLOSED;
  }
}

export function coreLaneWorkerEnabled(): boolean {
  return process.env.IMCODES_CORE_LINK_WORKER !== '0' && !process.env.VITEST;
}
