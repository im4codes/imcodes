import { watch, type FSWatcher, createReadStream, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export interface AgyTranscriptRow {
  step_index: number; type: string; status: string; source?: string; content?: string; model?: string;
  error?: string; error_code?: number; created_at?: string;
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
}
const BACKGROUND_TASK_RUNNING_RE = /Tool is running as a background task with task id:/i;
const AGY_ASK_QUESTION_GENERIC_HEADER_RE =
  /^Created At: [^\r\n]+\r?\nCompleted At: [^\r\n]+\r?\n(?:The tool's output was truncated due to being too long\.[^\r\n]*\r?\n\r?\nHere is a preview with the middle of the output truncated:\r?\n)?Duration: [^\r\n]+\r?\n(?=A1: )/;
const AGY_ASK_QUESTION_ANSWER_BLOCK_RE = /^A([1-9]\d*): /;
const AGY_ASK_QUESTION_MIDDLE_TRUNC_RE =
  /\r?\n<truncated \d+(?: of \d+)? bytes from the middle of the output>\r?\n/;
const AGY_NON_INTERACTIVE_PREFIX_RE = /^Command exited with code\b/i;
const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export interface AgyInteractiveAnswerPayload {
  body: string;
  sections: string[];
  middleTruncated: boolean;
  prefix?: string;
  suffix?: string;
}

/**
 * Parse AG native `ask_question` GENERIC completion rows strictly.
 * Requires the exact `Created At:` / `Completed At:` timing header, optionally
 * followed by AG's middle-truncation notice, then `Duration:` and sequential
 * `A1: `, `A2: `, ... blocks so ordinary tool outputs never match.
 */
export function extractAgyInteractiveAnswerPayload(
  row: AgyTranscriptRow,
): AgyInteractiveAnswerPayload | undefined {
  if (row.type !== 'GENERIC') return undefined;
  if (row.source !== 'MODEL') return undefined;
  const normalizedStatus = typeof row.status === 'string' ? row.status.trim().toUpperCase() : '';
  if (normalizedStatus && normalizedStatus !== 'DONE') return undefined;
  const content = row.content;
  if (typeof content !== 'string') return undefined;

  const headerMatch = AGY_ASK_QUESTION_GENERIC_HEADER_RE.exec(content);
  if (!headerMatch) return undefined;
  const afterHeader = content.slice(headerMatch[0].length);
  const bodyWithoutPrefix = afterHeader.slice('A1: '.length);
  if (AGY_NON_INTERACTIVE_PREFIX_RE.test(bodyWithoutPrefix.trimStart())) return undefined;

  const truncMatch = AGY_ASK_QUESTION_MIDDLE_TRUNC_RE.exec(bodyWithoutPrefix);
  if (truncMatch) {
    const prefix = bodyWithoutPrefix.slice(0, truncMatch.index).trimEnd();
    const suffix = bodyWithoutPrefix.slice(truncMatch.index + truncMatch[0].length).trimStart();
    if (!prefix || !suffix) return undefined;
    return {
      body: bodyWithoutPrefix.trim(),
      sections: [bodyWithoutPrefix.trim()],
      middleTruncated: true,
      prefix,
      suffix,
    };
  }

  const lines = afterHeader.split(/\r?\n/);
  const sections: string[] = [];
  let expectedIndex = 1;
  let currentLines: string[] | undefined;
  for (const line of lines) {
    const blockMatch = AGY_ASK_QUESTION_ANSWER_BLOCK_RE.exec(line);
    if (blockMatch && Number(blockMatch[1]) === expectedIndex) {
      if (currentLines) sections.push(currentLines.join('\n').trim());
      currentLines = [line.slice(blockMatch[0].length)];
      expectedIndex += 1;
      continue;
    }
    if (!currentLines) return undefined;
    currentLines.push(line);
  }
  if (currentLines) sections.push(currentLines.join('\n').trim());
  const nonEmpty = sections.filter(section => section.length > 0);
  if (nonEmpty.length === 0) return undefined;
  return {
    body: nonEmpty[0],
    sections: nonEmpty,
    middleTruncated: false,
  };
}

export function isAgyAskQuestionGenericAnswerRow(row: AgyTranscriptRow): boolean {
  const normalizedStatus = typeof row.status === 'string' ? row.status.trim().toUpperCase() : '';
  if (normalizedStatus !== 'DONE') return false;
  return extractAgyInteractiveAnswerPayload(row) !== undefined;
}

export function isAgyTranscriptCancelStatus(rowStatus?: string): boolean {
  const normalized = typeof rowStatus === 'string' ? rowStatus.trim().toUpperCase() : '';
  return normalized === 'CANCELLED'
    || normalized === 'CANCELED'
    || normalized === 'INTERRUPTED';
}

const AGY_STREAM_IDLE_TIMEOUT_RE = /\b(?:stream idle timeout|context deadline exceeded)\b/i;

export function getAgyTranscriptErrorText(row: AgyTranscriptRow): string | undefined {
  if (typeof row.error === 'string' && row.error.trim()) return row.error.trim();
  if (typeof row.content === 'string' && row.content.trim()) return row.content.trim();
  return undefined;
}

export function isAgyStreamIdleTimeoutError(text?: string): boolean {
  return typeof text === 'string' && AGY_STREAM_IDLE_TIMEOUT_RE.test(text);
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
  private fileWatcherGeneration = 0;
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
  private deliveredAskAnswerGenericSteps = new Set<number>();
  private latestUsage?: AgyStepUsage;
  private watched?: { dir: string; ino: number; dev: number };
  private fileWatched?: { ino: number; dev: number };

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
    const watchRotationWhileBound = process.platform === 'darwin';
    if (this.closed || (!watchRotationWhileBound && this.fileWatcher) || this.pendingFileProbe) return;
    // Before this.file exists (or while waiting for a replacement after rename),
    // and on Darwin even while fileWatcher is bound (Darwin skips directory
    // fs.watch() completely to avoid libuv uv__fsevents_init / FSEventStreamStop
    // stalls), probe lightly with unref'd async stat(this.file) to detect creation
    // or (dev, ino) / disappearance parent-directory rotation without re-reading
    // unchanged files.
    this.pendingFileProbe = setInterval(() => {
      if (this.closed || (!watchRotationWhileBound && this.fileWatcher)) {
        this.stopPendingFileProbe();
        return;
      }
      if (this.pendingFileProbing) return;
      this.pendingFileProbing = true;
      const watcherAtStart = this.fileWatcher;
      const watchedAtStart = this.fileWatched ? { ...this.fileWatched } : undefined;
      const generationAtStart = this.fileWatcherGeneration;
      void stat(this.file)
        .then((info) => {
          if (this.closed || this.fileWatcherGeneration !== generationAtStart || this.fileWatcher !== watcherAtStart) {
            return;
          }
          if (!watcherAtStart) {
            if (info.isFile()) {
              this.schedule();
            }
            return;
          }
          if (
            !info.isFile()
            || Number(info.ino) !== watchedAtStart?.ino
            || Number(info.dev) !== watchedAtStart?.dev
          ) {
            this.closeFileWatcher();
            this.schedule();
          }
        })
        .catch(() => {
          if (
            watcherAtStart
            && !this.closed
            && this.fileWatcherGeneration === generationAtStart
            && this.fileWatcher === watcherAtStart
          ) {
            this.closeFileWatcher();
          }
        })
        .finally(() => { this.pendingFileProbing = false; });
    }, 150);
    this.pendingFileProbe.unref?.();
  }

  private closeFileWatcher(): void {
    this.fileWatcherGeneration += 1;
    this.fileWatcher?.close();
    this.fileWatcher = undefined;
    this.fileWatched = undefined;
    if (!this.closed) this.ensurePendingFileProbe();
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
      if (process.platform === 'darwin') this.ensurePendingFileProbe();
      else this.stopPendingFileProbe();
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
          }
        }
        this.schedule();
      });
      watcher.on('error', () => {
        if (this.fileWatcher === watcher) {
          this.closeFileWatcher();
        }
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
      this.fileWatcherGeneration += 1;
      if (process.platform === 'darwin') {
        this.ensurePendingFileProbe();
      } else {
        this.stopPendingFileProbe();
      }
      return true;
    } catch {
      this.closeFileWatcher();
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
      if (process.platform === 'darwin') {
        // Node/libuv v24 unconditionally invokes uv__fsevents_init() for ANY directory
        // fs.watch() on Darwin even when recursive is false, blocking close() synchronously
        // in FSEventStreamStop() under overloaded fseventsd. Never call fs.watch(dir) on
        // Darwin; rely on regular-file kqueue watch plus the unref'd async stat probe.
        this.watcher?.close();
        this.watcher = undefined;
        this.watched = undefined;
        if (dir !== target) {
          this.closeFileWatcher();
        } else {
          await this.armFile();
        }
        this.ensurePendingFileProbe();
        return;
      }
      if (dir !== target) this.closeFileWatcher();
      if (dir === this.watched?.dir && Number(identity.ino) === this.watched.ino && Number(identity.dev) === this.watched.dev) {
        if (dir === target) await this.armFile();
        return;
      }
      this.watcher?.close(); this.watched = { dir, ino: Number(identity.ino), dev: Number(identity.dev) };
      try {
        // Keep recursive: true solely for Windows ancestor watches before target exists.
        const dirWatchOpts = process.platform === 'win32' && dir !== target
          ? { persistent: false, recursive: true }
          : { persistent: false };
        const watcher = watch(
          dir,
          dirWatchOpts,
          () => {
            if (this.closed || this.watcher !== watcher) return;
            this.schedule();
          },
        );
        this.watcher = watcher;
        watcher.on('error', () => {
          if (this.watcher === watcher) {
            this.watcher.close();
            this.watcher = undefined;
            this.watched = undefined;
          }
        });
        this.schedule();
      } catch { this.watcher = undefined; this.watched = undefined; return; }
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
      } else if (size < this.offset) {
        this.truncationEpoch += 1;
        this.offset = 0; this.parsedBytes = 0; this.partial = ''; this.decoder = new StringDecoder('utf8');
      }
      this.dev = dev;
      this.inode = ino;
      if (size <= this.offset) return;
      const incarnation = `${dev}:${ino}:${this.truncationEpoch}`;
      const end = size;
      for await (const bytes of createReadStream(this.file, { start: this.offset, end: end - 1, highWaterMark: 64 * 1024 })) {
        if (this.closed) return;
        this.partial += this.decoder.write(bytes as Buffer);
        let lineEnd: number;
        while ((lineEnd = this.partial.indexOf('\n')) >= 0) {
          const line = this.partial.slice(0, lineEnd); this.partial = this.partial.slice(lineEnd + 1);
          const rowByteEnd = this.parsedBytes + Buffer.byteLength(line, 'utf8') + 1;
          this.parsedBytes = rowByteEnd;
          let row: AgyTranscriptRow;
          try { row = JSON.parse(line) as AgyTranscriptRow; } catch { continue; }
          if (!Number.isSafeInteger(row.step_index)) continue;
          const normalizedStatus = typeof row.status === 'string' ? row.status.trim().toUpperCase() : '';
          const isAskAnswerGenericDone = row.type === 'GENERIC'
            && normalizedStatus === 'DONE'
            && isAgyAskQuestionGenericAnswerRow(row);
          if (row.step_index <= this.lastStep) {
            if (!isAskAnswerGenericDone || this.deliveredAskAnswerGenericSteps.has(row.step_index)) {
              continue;
            }
          }
          const allowTerminalErrorOrCancel = row.type === 'ERROR_MESSAGE' || (
            (row.type === 'SYSTEM_ERROR' || row.type === 'GENERIC')
            && isAgyTranscriptFailureStatus(normalizedStatus)
          );
          const allowRunningBackgroundTask = row.type === 'GENERIC'
            && normalizedStatus === 'RUNNING'
            && BACKGROUND_TASK_RUNNING_RE.test(row.content ?? '');
          if (normalizedStatus !== 'DONE' && !allowRunningBackgroundTask && !allowTerminalErrorOrCancel) continue;
          if (isAskAnswerGenericDone) this.deliveredAskAnswerGenericSteps.add(row.step_index);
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
          if (!this.closed && !baseline) this.onRow(row, { incarnation, byteOffset: rowByteEnd });
        }
      }
      this.offset = end;
    } catch {
      // Missing during creation/rotation is retried only on a filesystem event
      // or explicit native boundary; no timer retry and no invented output.
    }
  }
  close(): void {
    this.closed = true;
    this.fileWatcherGeneration += 1;
    this.stopPendingFileProbe();
    this.watcher?.close(); this.watcher = undefined; this.watched = undefined;
    this.closeFileWatcher();
    if (this.timer) clearTimeout(this.timer); this.timer = undefined;
  }
}
