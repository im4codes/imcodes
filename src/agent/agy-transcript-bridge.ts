import { watch, watchFile, unwatchFile, type FSWatcher, createReadStream, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export interface AgyTranscriptRow {
  step_index: number; type: string; status: string; source?: string; content?: string; model?: string;
  tool_calls?: Array<{ name?: string; args?: unknown }>;
  input_tokens?: number; output_tokens?: number; cache_read_tokens?: number;
}
export interface AgyStepUsage {
  stepIndex: number;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
}
export interface AgyTranscriptCursor {
  incarnation: string;
  byteOffset: number;
  trackedGenericCompletion?: boolean;
}
const BACKGROUND_TASK_RUNNING_RE = /Tool is running as a background task with task id:/i;
const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function isAgyTranscriptCancelStatus(rowStatus?: string): boolean {
  const normalized = typeof rowStatus === 'string' ? rowStatus.trim().toUpperCase() : '';
  return normalized === 'CANCELLED'
    || normalized === 'CANCELED'
    || normalized === 'INTERRUPTED';
}

export function isAgyTranscriptFailureStatus(rowStatus?: string): boolean {
  const normalized = typeof rowStatus === 'string' ? rowStatus.trim().toUpperCase() : '';
  return normalized === 'ERROR'
    || normalized === 'FAILED'
    || isAgyTranscriptCancelStatus(rowStatus);
}
export function isAgyCompactionTranscriptRow(row: AgyTranscriptRow): boolean {
  if (row.status !== 'DONE' || typeof row.content !== 'string') return false;
  const trimmed = row.content.trimStart();
  return (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && trimmed.startsWith('<CONTEXT_SUMMARY>'))
    || (row.type === 'CHECKPOINT' && row.source === 'SYSTEM' && trimmed.startsWith('# Resuming from a compaction'));
}
export function agyTranscriptFile(home: string, id: string): string | undefined {
  if (!path.isAbsolute(home) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(id)) return;
  return path.join(home, '.gemini/antigravity-cli/brain', id, '.system_generated/logs/transcript_full.jsonl');
}

/** AG 1.5 ACP ends its stdout subscription at prompt RPC completion, even
 * though its native engine keeps executing reactive child wakeups. Watch only
 * this known owner's file; never poll or start a second native prompt. */
export class AgyTranscriptBridge {
  private watcher?: FSWatcher;
  private fileWatcher?: FSWatcher;
  private pendingFileProbe?: ReturnType<typeof setInterval>;
  private pendingFileProbing = false;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private reading?: Promise<void>;
  private again = false;
  private offset = 0;
  private parsedBytes = 0;
  private dev?: number;
  private inode?: number;
  private truncationEpoch = 0;
  private partial = '';
  private decoder = new StringDecoder('utf8');
  private lastStep = -1;
  private latestUsage?: AgyStepUsage;
  private watched?: { dir: string; ino: number; dev: number };
  private fileWatched?: { ino: number; dev: number };
  private statFallbackArmed = false;
  private readonly openGenericSteps = new Map<number, { emittedRunning: boolean; byteOffset?: number }>();
  private readonly onStatChange = (
    curr: { ctimeMs: number; mtimeMs: number; size: number; ino: number; nlink: number },
    prev: { ctimeMs: number; mtimeMs: number; size: number; ino: number; nlink: number },
  ): void => {
    if (this.closed) return;
    if (
      curr.ctimeMs !== prev.ctimeMs
      || curr.mtimeMs !== prev.mtimeMs
      || curr.size !== prev.size
      || curr.ino !== prev.ino
      || curr.nlink !== prev.nlink
    ) {
      this.schedule();
    }
  };

  constructor(readonly file: string, private readonly onRow: (row: AgyTranscriptRow, cursor?: AgyTranscriptCursor) => void) {}
  get isClosed(): boolean { return this.closed; }
  get latestStepUsage(): AgyStepUsage | undefined {
    return this.latestUsage ? { ...this.latestUsage } : undefined;
  }
  currentCursor(): AgyTranscriptCursor | undefined {
    try {
      const s = statSync(this.file);
      const dev = Number(s.dev);
      const ino = Number(s.ino);
      const size = Number(s.size);
      const epoch = this.inode !== undefined && this.dev === dev && this.inode === ino
        ? (size < this.offset ? this.truncationEpoch + 1 : this.truncationEpoch)
        : 0;
      return { incarnation: `${dev}:${ino}:${epoch}`, byteOffset: size };
    } catch {
      return undefined;
    }
  }
  async resume(): Promise<void> { this.closed = false; await this.flush(); }

  async start(replayExisting = false): Promise<void> {
    // Baseline is read once (without replay callbacks) so rotation cannot
    // replay an old SYSTEM_MESSAGE from a restored conversation.
    await this.run(!replayExisting);
  }

  private stopPendingFileProbe(): void {
    if (this.pendingFileProbe) {
      clearInterval(this.pendingFileProbe);
      this.pendingFileProbe = undefined;
    }
  }

  private ensurePendingFileProbe(): void {
    if (this.closed || this.fileWatcher || this.pendingFileProbe) return;
    // Before this.file exists (or while waiting for a replacement after rename),
    // directory fs.watch() relies on fseventsd on macOS, which can stall >5s under
    // heavy CI load. Probe lightly until armFile() binds kernel kqueue EVFILT_VNODE.
    this.pendingFileProbe = setInterval(() => {
      if (this.closed || this.fileWatcher) {
        this.stopPendingFileProbe();
        return;
      }
      if (this.pendingFileProbing) return;
      this.pendingFileProbing = true;
      void stat(this.file)
        .then((info) => {
          if (!this.closed && !this.fileWatcher && info.isFile()) {
            this.schedule();
          }
        })
        .catch(() => { /* file not created yet */ })
        .finally(() => { this.pendingFileProbing = false; });
    }, 150);
    this.pendingFileProbe.unref?.();
  }

  private closeFileWatcher(): void {
    this.fileWatcher?.close();
    this.fileWatcher = undefined;
    this.fileWatched = undefined;
    if (!this.closed) this.ensurePendingFileProbe();
  }

  private armStatFallback(): void {
    if (this.closed || this.statFallbackArmed) return;
    this.statFallbackArmed = true;
    watchFile(this.file, { persistent: false, interval: 150 }, this.onStatChange);
  }

  private disarmStatFallback(): void {
    if (!this.statFallbackArmed) return;
    this.statFallbackArmed = false;
    unwatchFile(this.file, this.onStatChange);
  }

  private trackOpenGenericStep(stepIndex: number, emittedRunning: boolean, byteOffset: number): void {
    const existing = this.openGenericSteps.get(stepIndex);
    if (existing) {
      existing.byteOffset = byteOffset;
      if (emittedRunning) existing.emittedRunning = true;
      return;
    }
    if (this.openGenericSteps.size >= 64) {
      const oldest = this.openGenericSteps.keys().next().value;
      if (oldest !== undefined) this.openGenericSteps.delete(oldest);
    }
    this.openGenericSteps.set(stepIndex, { emittedRunning, byteOffset });
  }

  private resolveScanStart(): number {
    let scanStart = this.offset;
    for (const entry of this.openGenericSteps.values()) {
      if (entry.byteOffset !== undefined && entry.byteOffset < scanStart) {
        scanStart = entry.byteOffset;
      }
    }
    return scanStart;
  }

  private async armFile(): Promise<boolean> {
    if (this.closed) return false;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(this.file);
      if (!info.isFile()) {
        this.closeFileWatcher();
        return false;
      }
    } catch {
      this.closeFileWatcher();
      return false;
    }
    if (this.closed) return false;
    let ino = Number(info.ino);
    let dev = Number(info.dev);
    if (this.fileWatcher && this.fileWatched?.ino === ino && this.fileWatched.dev === dev) {
      this.stopPendingFileProbe();
      this.disarmStatFallback();
      return false;
    }
    this.closeFileWatcher();
    try {
      // Non-recursive file watch binds the kernel vnode directly (kqueue EVFILT_VNODE
      // on macOS), bypassing fseventsd coalescing latency under heavy CI load.
      const watcher = watch(this.file, { persistent: false }, (eventType) => {
        if (this.closed || this.fileWatcher !== watcher) return;
        if (eventType === 'rename') {
          // On macOS kqueue, libuv maps NOTE_ATTRIB metadata flushes to 'rename'
          // even when (dev, ino) is unchanged. Keep the healthy vnode watcher
          // attached unless the path disappeared, became non-regular, or changed inode.
          let sameFile = false;
          try {
            const cur = statSync(this.file);
            sameFile = cur.isFile()
              && Number(cur.ino) === this.fileWatched?.ino
              && Number(cur.dev) === this.fileWatched?.dev;
          } catch {
            sameFile = false;
          }
          if (!sameFile) {
            this.closeFileWatcher();
            if (!this.closed && !this.watcher) {
              this.armStatFallback();
            }
          }
        }
        this.schedule();
      });
      watcher.on('error', () => {
        if (this.closed || this.fileWatcher !== watcher) return;
        this.closeFileWatcher();
        if (!this.closed && !this.watcher) {
          this.armStatFallback();
        }
        this.schedule();
      });
      try {
        const after = statSync(this.file);
        if (!after.isFile() || Number(after.ino) !== ino || Number(after.dev) !== dev) {
          watcher.close();
          this.schedule();
          return false;
        }
      } catch {
        watcher.close();
        return false;
      }
      this.fileWatcher = watcher;
      this.fileWatched = { ino, dev };
      this.stopPendingFileProbe();
      this.disarmStatFallback();
      return true;
    } catch {
      this.closeFileWatcher();
      if (!this.closed && !this.watcher) {
        this.armStatFallback();
      }
      return false;
    }
  }

  private async arm(): Promise<void> {
    const target = path.dirname(this.file);
    while (!this.closed) {
      // Native session/new can return before its logs directory exists. Watch
      // the nearest existing ancestor until creation, then narrow the watcher.
      let dir = target;
      let identity: Awaited<ReturnType<typeof stat>> | undefined;
      while (true) {
        try { const info = await stat(dir); if (info.isDirectory()) { identity = info; break; } } catch { /* descend on the next creation event */ }
        const parent = path.dirname(dir); if (parent === dir) { this.closeFileWatcher(); return; } dir = parent;
      }
      if (this.closed || !identity) return;
      if (dir !== target) this.closeFileWatcher();
      if (dir === this.watched?.dir && Number(identity.ino) === this.watched.ino && Number(identity.dev) === this.watched.dev) {
        this.disarmStatFallback();
        if (dir === target) await this.armFile();
        return;
      }
      this.watcher?.close(); this.watched = { dir, ino: Number(identity.ino), dev: Number(identity.dev) };
      try {
        const watcher = watch(
          dir,
          { persistent: false, recursive: process.platform === 'darwin' || process.platform === 'win32' },
          () => {
            if (this.closed || this.watcher !== watcher) return;
            this.schedule();
          },
        );
        this.watcher = watcher;
        this.disarmStatFallback();
        watcher.on('error', () => {
          if (this.closed || this.watcher !== watcher) return;
          this.watcher.close();
          this.watcher = undefined;
          this.watched = undefined;
          if (!this.closed && !this.fileWatcher) {
            this.armStatFallback();
          }
          this.schedule();
        });
        this.schedule();
      } catch {
        this.watcher = undefined;
        this.watched = undefined;
        if (dir === target) {
          await this.armFile();
        }
        if (!this.closed && !this.watcher && !this.fileWatcher) {
          this.armStatFallback();
        }
        return;
      }
      if (dir === target) {
        await this.armFile();
        return;
      }
    }
  }
  private schedule(): void {
    if (this.closed || this.timer) return;
    // Event coalescing gives native ACP frames precedence, not a polling loop.
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, 60);
    this.timer.unref?.();
  }
  flush(): Promise<void> {
    return this.run(false);
  }
  private run(baseline: boolean): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.reading) {
      if (!baseline) this.again = true;
      return this.reading;
    }
    let first = baseline;
    this.reading = (async () => {
      do {
        this.again = false;
        const isBaseline = first;
        first = false;
        await this.arm();
        await this.read(isBaseline);
      } while (this.again && !this.closed);
    })().finally(() => { this.reading = undefined; });
    return this.reading;
  }
  private async read(baseline = false): Promise<void> {
    try {
      let s: Awaited<ReturnType<typeof stat>>;
      try {
        s = await stat(this.file);
        if (!s.isFile()) {
          this.closeFileWatcher();
          return;
        }
      } catch {
        this.closeFileWatcher();
        return;
      }
      const dev = Number(s.dev);
      const ino = Number(s.ino);
      const size = Number(s.size);
      if (!this.fileWatcher || this.fileWatched?.ino !== ino || this.fileWatched.dev !== dev) {
        if (await this.armFile() && !this.closed) this.again = true;
      }
      if (this.inode === undefined || this.dev !== dev || this.inode !== ino) {
        this.truncationEpoch = 0;
        this.offset = 0; this.parsedBytes = 0; this.partial = ''; this.decoder = new StringDecoder('utf8');
        for (const entry of this.openGenericSteps.values()) entry.byteOffset = undefined;
      } else if (size < this.offset) {
        this.truncationEpoch += 1;
        this.offset = 0; this.parsedBytes = 0; this.partial = ''; this.decoder = new StringDecoder('utf8');
        for (const entry of this.openGenericSteps.values()) entry.byteOffset = undefined;
      }
      this.dev = dev;
      this.inode = ino;
      const scanStart = this.resolveScanStart();
      if (size <= scanStart) return;
      if (scanStart < this.offset) {
        this.parsedBytes = scanStart;
        this.partial = '';
        this.decoder = new StringDecoder('utf8');
      }
      const incarnation = `${dev}:${ino}:${this.truncationEpoch}`;
      const end = size;
      let trailingRunningOffset: number | undefined;
      for await (const bytes of createReadStream(this.file, { start: scanStart, end: end - 1, highWaterMark: 64 * 1024 })) {
        if (this.closed) return;
        this.partial += this.decoder.write(bytes as Buffer);
        let lineEnd: number;
        while ((lineEnd = this.partial.indexOf('\n')) >= 0) {
          const line = this.partial.slice(0, lineEnd); this.partial = this.partial.slice(lineEnd + 1);
          const rowByteStart = this.parsedBytes;
          const rowByteEnd = rowByteStart + Buffer.byteLength(line, 'utf8') + 1;
          this.parsedBytes = rowByteEnd;
          let row: AgyTranscriptRow;
          try { row = JSON.parse(line) as AgyTranscriptRow; } catch { continue; }
          if (!Number.isSafeInteger(row.step_index)) continue;
          const normalizedStatus = typeof row.status === 'string' ? row.status.trim().toUpperCase() : '';
          const allowTerminalErrorOrCancel = (
            row.type === 'SYSTEM_ERROR'
            || row.type === 'GENERIC'
          ) && isAgyTranscriptFailureStatus(normalizedStatus);
          const existingOpenGeneric = row.type === 'GENERIC' ? this.openGenericSteps.get(row.step_index) : undefined;
          const isTerminalStatus = normalizedStatus === 'DONE' || allowTerminalErrorOrCancel;
          const isTrackedRunningGenericCompletion = Boolean(existingOpenGeneric && isTerminalStatus);
          if (row.step_index <= this.lastStep && !isTrackedRunningGenericCompletion) {
            if (row.type === 'GENERIC' && normalizedStatus === 'RUNNING' && existingOpenGeneric) {
              existingOpenGeneric.byteOffset = rowByteStart;
            }
            continue;
          }
          const allowRunningBackgroundTask = row.type === 'GENERIC'
            && normalizedStatus === 'RUNNING'
            && BACKGROUND_TASK_RUNNING_RE.test(row.content ?? '');
          if (normalizedStatus !== 'DONE' && !allowRunningBackgroundTask && !allowTerminalErrorOrCancel) {
            if (row.type === 'GENERIC' && normalizedStatus === 'RUNNING') {
              this.trackOpenGenericStep(row.step_index, existingOpenGeneric?.emittedRunning ?? false, rowByteStart);
            }
            if (normalizedStatus === 'RUNNING' && trailingRunningOffset === undefined) {
              trailingRunningOffset = rowByteStart;
            }
            continue;
          }
          let trackedGenericCompletion = false;
          if (isTrackedRunningGenericCompletion) {
            this.openGenericSteps.delete(row.step_index);
            trackedGenericCompletion = true;
            if (trailingRunningOffset === rowByteStart) trailingRunningOffset = undefined;
          } else if (allowRunningBackgroundTask) {
            const alreadyEmitted = existingOpenGeneric?.emittedRunning === true;
            this.trackOpenGenericStep(row.step_index, true, rowByteStart);
            if (trailingRunningOffset === undefined) {
              trailingRunningOffset = rowByteStart;
            }
            if (alreadyEmitted) {
              this.lastStep = Math.max(this.lastStep, row.step_index);
              continue;
            }
          } else {
            trailingRunningOffset = undefined;
          }
          this.lastStep = Math.max(this.lastStep, row.step_index);
          if (isAgyCompactionTranscriptRow(row)) {
            this.latestUsage = undefined;
          } else if (
            row.type === 'PLANNER_RESPONSE'
            && row.status === 'DONE'
            && (isFiniteNonNegative(row.input_tokens) || isFiniteNonNegative(row.cache_read_tokens))
          ) {
            this.latestUsage = {
              stepIndex: row.step_index,
              ...(isFiniteNonNegative(row.input_tokens) ? { input_tokens: row.input_tokens } : {}),
              ...(isFiniteNonNegative(row.cache_read_tokens) ? { cache_read_tokens: row.cache_read_tokens } : {}),
              ...(isFiniteNonNegative(row.output_tokens) ? { output_tokens: row.output_tokens } : {}),
            };
          }
          if (!this.closed && !baseline) {
            this.onRow(row, {
              incarnation,
              byteOffset: rowByteEnd,
              ...(trackedGenericCompletion ? { trackedGenericCompletion: true } : {}),
            });
          }
        }
      }
      if (trailingRunningOffset !== undefined) {
        this.offset = trailingRunningOffset;
        this.parsedBytes = trailingRunningOffset;
        this.partial = '';
        this.decoder = new StringDecoder('utf8');
      } else {
        this.offset = end;
      }
    } catch {
      // Missing during creation/rotation is retried only on a filesystem event
      // or explicit native boundary; no timer retry and no invented output.
    }
  }
  close(): void {
    this.closed = true;
    this.stopPendingFileProbe();
    this.watcher?.close(); this.watcher = undefined; this.watched = undefined;
    this.closeFileWatcher();
    this.disarmStatFallback();
    if (this.timer) clearTimeout(this.timer); this.timer = undefined;
  }
}
