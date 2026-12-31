import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';

let onBeforeReadCall: ((callIndex: number, realPath: string, fh: { truncate: (len: number) => Promise<void> }) => Promise<void>) | null = null;
let readCallIndex = 0;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const fh = await actual.open(...args);
      const originalRead = fh.read.bind(fh);
      const targetPath = String(args[0]);
      const wrappedRead = (async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        const idx = readCallIndex;
        readCallIndex += 1;
        if (onBeforeReadCall) {
          await onBeforeReadCall(idx, targetPath, {
            truncate: async (len: number) => {
              await actual.truncate(targetPath, len);
            },
          });
        }
        return originalRead(buffer, offset, length, position);
      }) as typeof fh.read;
      return Object.assign(fh, { read: wrappedRead });
    },
  };
});

import { readFileRangeUtf8 } from '../../src/daemon/fs-read-range.js';

describe('fs.read range concurrent truncation / short-read handling', () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    onBeforeReadCall = null;
    readCallIndex = 0;
    await Promise.all(cleanup.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
  });

  async function createEmojiFixture(content = '😀AB'): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'imcodes-fs-range-trunc-'));
    cleanup.push(dir);
    const filePath = path.join(dir, 'sample.log');
    await writeFile(filePath, content, 'utf8');
    return realpath(filePath);
  }

  it('returns stale_read when truncated to 0 bytes before initial read', async () => {
    const real = await createEmojiFixture('😀AB');
    onBeforeReadCall = async (idx, _p, target) => {
      if (idx === 0) await target.truncate(0);
    };
    const res = await readFileRangeUtf8(real, { mode: 'seek', offset: 0, length: 4, hardCapBytes: 1024 });
    expect(res).toEqual({ status: 'error', error: FS_READ_ERROR_CODES.STALE_READ });
  });

  it('returns stale_read when truncated mid-emoji before initial read', async () => {
    const real = await createEmojiFixture('😀AB');
    onBeforeReadCall = async (idx, _p, target) => {
      if (idx === 0) await target.truncate(2);
    };
    const res = await readFileRangeUtf8(real, { mode: 'seek', offset: 0, length: 4, hardCapBytes: 1024 });
    expect(res).toEqual({ status: 'error', error: FS_READ_ERROR_CODES.STALE_READ });
  });

  it('returns stale_read when truncated before continuation-byte peek read', async () => {
    const real = await createEmojiFixture('😀AB');
    onBeforeReadCall = async (idx, _p, target) => {
      if (idx === 1) await target.truncate(2);
    };
    // offset=1 hits 0x9F (1 byte); peek read expects 2 more bytes at offset 2..3.
    const res = await readFileRangeUtf8(real, { mode: 'seek', offset: 1, length: 1, hardCapBytes: 1024 });
    expect(res).toEqual({ status: 'error', error: FS_READ_ERROR_CODES.STALE_READ });
  });

  it('returns stale_read when truncated before aligned re-read', async () => {
    const real = await createEmojiFixture('😀AB');
    onBeforeReadCall = async (idx, _p, target) => {
      if (idx === 2) await target.truncate(4);
    };
    // initialRead(offset=1, len=1) -> 0x9F; peekRead(offset=2, len=2) -> 0x98 0x80; reread(offset=4, len=1) short-reads.
    const res = await readFileRangeUtf8(real, { mode: 'seek', offset: 1, length: 1, hardCapBytes: 1024 });
    expect(res).toEqual({ status: 'error', error: FS_READ_ERROR_CODES.STALE_READ });
  });

  it('returns stale_read when truncated before multi-byte completion extra read (no U+FFFD)', async () => {
    const real = await createEmojiFixture('😀AB');
    onBeforeReadCall = async (idx, _p, target) => {
      if (idx === 1) await target.truncate(2);
    };
    // offset=0, length=2 reads [0xF0, 0x9F], then extraRead expects [0x98, 0x80] but file was cut to 2 bytes.
    const res = await readFileRangeUtf8(real, { mode: 'seek', offset: 0, length: 2, hardCapBytes: 1024 });
    expect(res).toEqual({ status: 'error', error: FS_READ_ERROR_CODES.STALE_READ });
  });

  it('succeeds normally when the log appends new bytes between stat and read', async () => {
    const real = await createEmojiFixture('😀AB');
    onBeforeReadCall = async (idx, p) => {
      if (idx === 0) await writeFile(p, '😀ABtail-appended', 'utf8');
    };
    const res = await readFileRangeUtf8(real, { mode: 'seek', offset: 0, length: 4, hardCapBytes: 1024 });
    expect(res).toMatchObject({
      status: 'ok',
      content: '😀',
      size: 6,
      offset: 0,
      bytesRead: 4,
      nextOffset: 4,
      eof: false,
      truncated: true,
    });
  });
});
