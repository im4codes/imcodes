import {
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { OWNER_MACHINE_AUTHORITY_FIELD, SHARED_MACHINE_AUTHORITY_FIELD } from './shared-machine-authority.js';

const AUTHORITY_ISSUE_SEQ_FIELD = 'authorityIssueSeq' as const;
const MAX_INBOUND_SCRUB_DEPTH = 128;
const EPHEMERAL_INBOUND_AUTHORITY_FIELDS: ReadonlySet<string> = new Set([
  SHARED_MACHINE_AUTHORITY_FIELD,
  OWNER_MACHINE_AUTHORITY_FIELD,
  AUTHORITY_ISSUE_SEQ_FIELD,
]);

export type CoreLaneScrubResult =
  | { ok: true; payload: string }
  | { ok: false; reason: 'depth_exceeded' | 'serialize_failed' };

export class CoreLaneInboundScrubError extends Error {
  constructor(readonly reason: 'depth_exceeded' | 'serialize_failed') {
    super(`core-lane inbound payload scrub failed: ${reason}`);
    this.name = 'CoreLaneInboundScrubError';
  }
}

/**
 * Depth-bounded iterative sanitizer so arbitrarily nested JSON cannot overflow
 * the call stack and fall back to persisting/replaying raw authority tokens.
 */
export function tryScrubCoreLaneInboundPayload(payload: string): CoreLaneScrubResult {
  if (!payload) return { ok: true, payload };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    // Non-JSON payloads cannot carry structured turn-authority fields.
    return { ok: true, payload };
  }
  if (!parsed || typeof parsed !== 'object') return { ok: true, payload };

  let changed = false;
  let rootCopy: unknown;
  const stack: Array<{ src: unknown; depth: number; assign: (val: unknown) => void }> = [
    { src: parsed, depth: 0, assign: (val) => { rootCopy = val; } },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.depth > MAX_INBOUND_SCRUB_DEPTH) {
      return { ok: false, reason: 'depth_exceeded' };
    }
    const { src, depth, assign } = frame;
    if (!src || typeof src !== 'object') {
      assign(src);
      continue;
    }
    if (Array.isArray(src)) {
      const nextArr = new Array<unknown>(src.length);
      assign(nextArr);
      for (let i = src.length - 1; i >= 0; i -= 1) {
        const idx = i;
        stack.push({
          src: src[idx],
          depth: depth + 1,
          assign: (val) => { nextArr[idx] = val; },
        });
      }
      continue;
    }
    const obj = src as Record<string, unknown>;
    const nextObj: Record<string, unknown> = {};
    assign(nextObj);
    const entries = Object.entries(obj);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [key, child] = entries[i]!;
      if (EPHEMERAL_INBOUND_AUTHORITY_FIELDS.has(key)) {
        changed = true;
        continue;
      }
      stack.push({
        src: child,
        depth: depth + 1,
        assign: (val) => { nextObj[key] = val; },
      });
    }
  }

  if (!changed) return { ok: true, payload };
  try {
    return { ok: true, payload: JSON.stringify(rootCopy) };
  } catch {
    return { ok: false, reason: 'serialize_failed' };
  }
}

/**
 * Strip pure-RAM turn-authority fields from a serialized inbound frame before
 * disk persistence or startup replay. Fails closed on scrub/serialization error.
 */
export function scrubCoreLaneInboundPayload(payload: string): string {
  const result = tryScrubCoreLaneInboundPayload(payload);
  if (!result.ok) throw new CoreLaneInboundScrubError(result.reason);
  return result.payload;
}

export type CoreLaneInboundRecord = {
  id: string;
  commandId: string;
  session: string;
  payload: string;
  ts: number;
};

type DiskRecord =
  | { kind: 'entry'; entry: CoreLaneInboundRecord }
  | { kind: 'ack'; id: string };

/** Small crash-safe inbox used by the link worker before it emits a receipt. */
export class CoreLaneInboundInbox {
  private readonly filePath: string;
  private readonly entries = new Map<string, CoreLaneInboundRecord>();
  private needsRewrite = false;

  /** `filePath` is required: the shared module cannot know the state directory (the daemon resolves it once and hands it to the worker). */
  constructor(filePath: string) {
    this.filePath = filePath;
    mkdirSync(join(filePath, '..'), { recursive: true });
    this.load();
  }

  pending(): CoreLaneInboundRecord[] {
    return [...this.entries.values()].sort((a, b) => a.ts - b.ts);
  }

  hasPendingRewrite(): boolean {
    return this.needsRewrite;
  }

  /** Retry deferred compaction / boundary / scrub rewrite until it succeeds cleanly. */
  flushRewrite(): boolean {
    if (!this.needsRewrite) return true;
    this.compact();
    this.needsRewrite = false;
    return true;
  }

  append(entry: CoreLaneInboundRecord): void {
    const payload = scrubCoreLaneInboundPayload(entry.payload);
    const sanitized = payload === entry.payload ? entry : { ...entry, payload };
    // Persist & fsync before publishing into the in-memory index so a failed
    // disk write never leaves an unpersisted record matching duplicate checks.
    this.appendDurable({ kind: 'entry', entry: sanitized });
    this.entries.set(sanitized.id, sanitized);
  }

  acknowledge(id: string): void {
    if (!this.entries.has(id)) return;
    // Persist & fsync the durable ACK before removing from memory so a write
    // failure keeps the entry pending for retry and preserves byte accounting.
    this.appendDurable({ kind: 'ack', id });
    this.entries.delete(id);
    if (this.entries.size === 0 || this.needsRewrite) {
      this.needsRewrite = true;
      try {
        this.flushRewrite();
      } catch {
        // The ACK record is already fsynced above; keep needsRewrite=true so
        // the worker retries compaction cleanly without blocking the commit.
      }
    }
  }

  private load(): void {
    let text = '';
    try { text = readFileSync(this.filePath, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return;
    }
    if (text.length > 0 && !text.endsWith('\n')) {
      // Torn/unterminated tail: must repair boundary before any future append.
      this.needsRewrite = true;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let record: DiskRecord;
      try {
        record = JSON.parse(line) as DiskRecord;
      } catch {
        // Ignore a torn line while marking the file for boundary repair so the
        // next append cannot concatenate onto partial bytes.
        this.needsRewrite = true;
        continue;
      }
      if (record.kind === 'entry' && record.entry?.id) {
        const scrubbed = tryScrubCoreLaneInboundPayload(record.entry.payload);
        if (!scrubbed.ok) {
          this.entries.delete(record.entry.id);
          this.needsRewrite = true;
          continue;
        }
        if (scrubbed.payload !== record.entry.payload) this.needsRewrite = true;
        this.entries.set(
          record.entry.id,
          scrubbed.payload === record.entry.payload ? record.entry : { ...record.entry, payload: scrubbed.payload },
        );
      } else if (record.kind === 'ack' && record.id) {
        this.entries.delete(record.id);
      } else {
        this.needsRewrite = true;
      }
    }
    if (this.needsRewrite) {
      try {
        this.flushRewrite();
      } catch {
        // Retain needsRewrite=true; blocked/dirty entries stay excluded in memory
        // and the worker / next write retries the safe rewrite before appending.
      }
    }
  }

  private appendDurable(record: DiskRecord): void {
    // Repair any torn boundary or pending dirty rewrite before appending a new line.
    if (this.needsRewrite) {
      this.flushRewrite();
    }
    const buf = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
    const fd = openSync(this.filePath, 'a+');
    try {
      // Read the trusted prior boundary first; if stat fails before any write
      // occurs, close and rethrow without touching existing disk contents.
      const priorSize = fstatSync(fd).size;
      try {
        let offset = 0;
        while (offset < buf.length) {
          offset += writeSync(fd, buf, offset, buf.length - offset);
        }
        fsyncSync(fd);
      } catch (error) {
        // Roll back partial writes in the same generation back to the known boundary.
        try {
          ftruncateSync(fd, priorSize);
          fsyncSync(fd);
        } catch {
          this.needsRewrite = true;
        }
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  }

  private compact(): void {
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    const body = [...this.entries.values()].map((entry) => JSON.stringify({ kind: 'entry', entry })).join('\n');
    writeFileSync(tmp, body ? `${body}\n` : '', 'utf8');
    // Windows rejects fsync on a read-only descriptor (EPERM).  Open the
    // freshly-written file read/write so the durability barrier is portable.
    const fd = openSync(tmp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.filePath);
  }
}

export function replayCoreLaneInbound(entries: readonly CoreLaneInboundRecord[], emit: (entry: CoreLaneInboundRecord) => void): void {
  for (const entry of entries) {
    const scrubbed = tryScrubCoreLaneInboundPayload(entry.payload);
    if (!scrubbed.ok) continue;
    emit(scrubbed.payload === entry.payload ? entry : { ...entry, payload: scrubbed.payload });
  }
}
