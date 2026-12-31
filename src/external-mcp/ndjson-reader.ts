/**
 * Byte-exact bounded NDJSON line accumulator.
 *
 * Keeps raw `Buffer` chunks untouched until a literal `0x0A` (`\n`) byte is found,
 * enforcing `maxLineBytes` on raw bytes BEFORE decoding UTF-8 so multi-byte CJK/emoji
 * sequences split across arbitrary IPC chunk boundaries are never corrupted.
 */
export interface BoundedNdjsonLineReader {
  push: (chunk: Buffer) => { lines: string[]; overflowed: boolean };
}

export function createBoundedNdjsonLineReader(maxLineBytes: number): BoundedNdjsonLineReader {
  let pending = Buffer.alloc(0);

  return {
    push(chunk: Buffer): { lines: string[]; overflowed: boolean } {
      const lines: string[] = [];
      let combined = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

      while (true) {
        const nlIdx = combined.indexOf(0x0a);
        if (nlIdx === -1) {
          if (combined.length > maxLineBytes) {
            pending = Buffer.alloc(0);
            return { lines, overflowed: true };
          }
          pending = combined.length === 0 ? Buffer.alloc(0) : Buffer.from(combined);
          return { lines, overflowed: false };
        }
        const rawLineEnd = nlIdx > 0 && combined[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
        if (rawLineEnd > maxLineBytes) {
          pending = Buffer.alloc(0);
          return { lines, overflowed: true };
        }
        const line = combined.subarray(0, rawLineEnd).toString('utf8');
        if (line.trim().length > 0) {
          lines.push(line);
        }
        combined = combined.subarray(nlIdx + 1);
      }
    },
  };
}
