import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fsFault = vi.hoisted(() => ({
  failNextFstat: false,
  partialNextWrite: false,
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    fstatSync: ((fd: number, ...rest: unknown[]) => {
      if (fsFault.failNextFstat) {
        fsFault.failNextFstat = false;
        const err = new Error('EIO: injected fstat failure') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return (actual.fstatSync as (...args: unknown[]) => unknown)(fd, ...rest);
    }) as typeof actual.fstatSync,
    writeSync: ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number, position?: number | null) => {
      if (fsFault.partialNextWrite) {
        fsFault.partialNextWrite = false;
        const partialLen = Math.min(10, length ?? buffer.byteLength);
        actual.writeSync(fd, buffer, offset ?? 0, partialLen, position ?? null);
        const err = new Error('ENOSPC: injected partial write failure') as NodeJS.ErrnoException;
        err.code = 'ENOSPC';
        throw err;
      }
      return actual.writeSync(fd, buffer, offset ?? 0, length, position ?? null);
    }) as typeof actual.writeSync,
  };
});

import { CoreLaneInboundInbox } from '../../shared/core-lane-inbox.js';

describe('core-lane inbox fstat & partial-write transaction boundary', () => {
  let dir: string;

  beforeEach(() => {
    fsFault.failNextFstat = false;
    fsFault.partialNextWrite = false;
    dir = mkdtempSync(join(tmpdir(), 'core-lane-inbox-faults-'));
  });

  afterEach(() => {
    fsFault.failNextFstat = false;
    fsFault.partialNextWrite = false;
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not truncate existing log when fstatSync fails on append or acknowledge, and rolls back real partial writes cleanly', () => {
    const file = join(dir, 'inbound.jsonl');
    const inbox = new CoreLaneInboundInbox(file);
    const first = {
      id: 'tx-1',
      commandId: 'c-tx-1',
      session: 'deck-a',
      payload: JSON.stringify({ type: 'session.send', commandId: 'c-tx-1', sessionName: 'deck-a', text: 'first' }),
      ts: 1,
    };
    const second = {
      id: 'tx-2',
      commandId: 'c-tx-2',
      session: 'deck-a',
      payload: JSON.stringify({ type: 'session.send', commandId: 'c-tx-2', sessionName: 'deck-a', text: 'second' }),
      ts: 2,
    };

    inbox.append(first);
    const initialSize = statSync(file).size;
    const initialBody = readFileSync(file, 'utf8');
    expect(initialSize).toBeGreaterThan(0);

    // 1. fstat EIO on append must NOT call ftruncate(fd, 0) or drop existing record.
    fsFault.failNextFstat = true;
    expect(() => inbox.append(second)).toThrow(/EIO/);
    expect(statSync(file).size).toBe(initialSize);
    expect(readFileSync(file, 'utf8')).toBe(initialBody);
    expect(inbox.pending()).toEqual([first]);
    expect(new CoreLaneInboundInbox(file).pending()).toEqual([first]);

    // 2. Partial write failure after fstat must roll back cleanly to initialSize.
    fsFault.partialNextWrite = true;
    expect(() => inbox.append(second)).toThrow(/ENOSPC/);
    expect(statSync(file).size).toBe(initialSize);
    expect(readFileSync(file, 'utf8')).toBe(initialBody);
    expect(inbox.pending()).toEqual([first]);

    // Retry succeeds cleanly and persists both records.
    inbox.append(second);
    const afterSecondSize = statSync(file).size;
    const afterSecondBody = readFileSync(file, 'utf8');
    expect(inbox.pending()).toEqual([first, second]);

    // 3. fstat EIO on acknowledge must keep both entries intact and NOT truncate file.
    fsFault.failNextFstat = true;
    expect(() => inbox.acknowledge(first.id)).toThrow(/EIO/);
    expect(statSync(file).size).toBe(afterSecondSize);
    expect(readFileSync(file, 'utf8')).toBe(afterSecondBody);
    expect(inbox.pending()).toEqual([first, second]);
    expect(new CoreLaneInboundInbox(file).pending()).toEqual([first, second]);

    // Retry acknowledge succeeds cleanly.
    inbox.acknowledge(first.id);
    expect(inbox.pending()).toEqual([second]);
    expect(new CoreLaneInboundInbox(file).pending()).toEqual([second]);
  });
});
