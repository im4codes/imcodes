import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OWNER_MACHINE_AUTHORITY_FIELD, SHARED_MACHINE_AUTHORITY_FIELD } from './shared-machine-authority.js';

const AUTHORITY_ISSUE_SEQ_FIELD = 'authorityIssueSeq' as const;
const EPHEMERAL_INBOUND_AUTHORITY_FIELDS: ReadonlySet<string> = new Set([
  SHARED_MACHINE_AUTHORITY_FIELD,
  OWNER_MACHINE_AUTHORITY_FIELD,
  AUTHORITY_ISSUE_SEQ_FIELD,
]);

function stripAuthorityFields(value: unknown): { value: unknown; changed: boolean } {
  if (!value || typeof value !== 'object') return { value, changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const stripped = stripAuthorityFields(item);
      if (stripped.changed) changed = true;
      return stripped.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  const obj = value as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(obj)) {
    if (EPHEMERAL_INBOUND_AUTHORITY_FIELDS.has(key)) {
      changed = true;
      continue;
    }
    const stripped = stripAuthorityFields(child);
    if (stripped.changed) changed = true;
    next[key] = stripped.value;
  }
  return changed ? { value: next, changed: true } : { value, changed: false };
}

/**
 * Strip pure-RAM turn-authority fields from a serialized inbound frame before
 * disk persistence or startup replay so opaque `trg_*` grants never touch disk
 * and legacy pre-fix files cannot replay stale authority tokens.
 */
export function scrubCoreLaneInboundPayload(payload: string): string {
  if (!payload) return payload;
  try {
    const parsed = JSON.parse(payload) as unknown;
    const stripped = stripAuthorityFields(parsed);
    return stripped.changed ? JSON.stringify(stripped.value) : payload;
  } catch {
    return payload;
  }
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

  /** `filePath` is required: the shared module cannot know the state directory (the daemon resolves it once and hands it to the worker). */
  constructor(filePath: string) {
    this.filePath = filePath;
    mkdirSync(join(filePath, '..'), { recursive: true });
    this.load();
  }

  pending(): CoreLaneInboundRecord[] {
    return [...this.entries.values()].sort((a, b) => a.ts - b.ts);
  }

  append(entry: CoreLaneInboundRecord): void {
    const payload = scrubCoreLaneInboundPayload(entry.payload);
    const sanitized = payload === entry.payload ? entry : { ...entry, payload };
    this.entries.set(sanitized.id, sanitized);
    this.appendDurable({ kind: 'entry', entry: sanitized });
  }

  acknowledge(id: string): void {
    if (!this.entries.delete(id)) return;
    this.appendDurable({ kind: 'ack', id });
    if (this.entries.size === 0) this.compact();
  }

  private load(): void {
    let text = '';
    try { text = readFileSync(this.filePath, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return;
    }
    let dirtyLegacy = false;
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const record = JSON.parse(line) as DiskRecord;
        if (record.kind === 'entry' && record.entry?.id) {
          const payload = scrubCoreLaneInboundPayload(record.entry.payload);
          if (payload !== record.entry.payload) dirtyLegacy = true;
          this.entries.set(record.entry.id, payload === record.entry.payload ? record.entry : { ...record.entry, payload });
        } else if (record.kind === 'ack' && record.id) {
          this.entries.delete(record.id);
        }
      } catch { /* ignore a torn final line; entries are retried from the last fsync */ }
    }
    if (dirtyLegacy) this.compact();
  }

  private appendDurable(record: DiskRecord): void {
    const fd = openSync(this.filePath, 'a');
    try {
      writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
      fsyncSync(fd);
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
    const payload = scrubCoreLaneInboundPayload(entry.payload);
    emit(payload === entry.payload ? entry : { ...entry, payload });
  }
}
