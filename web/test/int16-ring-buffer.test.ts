import { describe, expect, it, vi } from 'vitest';
import { Int16RingBuffer } from '../src/int16-ring-buffer.js';

describe('Int16RingBuffer', () => {
  it('handles empty buffer operations safely', () => {
    const rb = new Int16RingBuffer(8, 16);
    expect(rb.length).toBe(0);
    expect(Array.from(rb.shift(4))).toEqual([]);
    expect(rb.shiftInto(new Int16Array(4))).toBe(0);
    expect(Array.from(rb.toInt16Array())).toEqual([]);
    expect(Array.from(rb.drainToInt16Array())).toEqual([]);
    rb.push(new Int16Array(0));
    expect(rb.length).toBe(0);
  });

  it('fills exact capacity, wraps around cleanly, and preserves FIFO order across partial shifts', () => {
    const rb = new Int16RingBuffer(8, 8);
    rb.push(Int16Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(rb.length).toBe(8);
    expect(rb.capacity).toBe(8);

    const scratch = new Int16Array(3);
    expect(rb.shiftInto(scratch)).toBe(3);
    expect(Array.from(scratch)).toEqual([1, 2, 3]);
    expect(rb.length).toBe(5);

    // Push across wrap boundary
    rb.push(Int16Array.from([9, 10, 11]));
    expect(rb.length).toBe(8);
    expect(Array.from(rb.toInt16Array())).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);

    // Shift crossing wrap boundary into scratch buffer
    const dest = new Int16Array(6);
    expect(rb.shiftInto(dest, 6)).toBe(6);
    expect(Array.from(dest)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(rb.length).toBe(2);
    expect(Array.from(rb.drainToInt16Array())).toEqual([10, 11]);
    expect(rb.length).toBe(0);
  });

  it('drops oldest samples on overflow and handles single push larger than capacity', () => {
    const rb = new Int16RingBuffer(4, 6);
    rb.push(Int16Array.from([1, 2, 3, 4]));
    rb.push(Int16Array.from([5, 6, 7, 8]));
    expect(rb.length).toBe(6);
    expect(Array.from(rb.toInt16Array())).toEqual([3, 4, 5, 6, 7, 8]);

    // Single push exceeding maxCapacity retains only the newest maxCapacity samples
    rb.push(Int16Array.from([10, 11, 12, 13, 14, 15, 16, 17]));
    expect(rb.length).toBe(6);
    expect(rb.capacity).toBe(6);
    expect(Array.from(rb.toInt16Array())).toEqual([12, 13, 14, 15, 16, 17]);
  });

  it('supports per-push maxSamples cap for pre-ready bounded mode and unbounded growth after ready', () => {
    const rb = new Int16RingBuffer(4);
    // Pre-ready bounded to 5 samples
    rb.push(Int16Array.from([1, 2, 3, 4, 5, 6, 7]), 5);
    expect(rb.length).toBe(5);
    expect(Array.from(rb.toInt16Array())).toEqual([3, 4, 5, 6, 7]);

    // Post-ready unbounded push grows cleanly without dropping samples
    rb.push(Int16Array.from([8, 9, 10, 11, 12, 13, 14, 15]));
    expect(rb.length).toBe(13);
    expect(Array.from(rb.toInt16Array())).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  });

  it('clears cleanly and reuses backing storage without leaking old data', () => {
    const rb = new Int16RingBuffer(8, 16);
    rb.push(Int16Array.from([10, 20, 30, 40, 50, 60]));
    expect(rb.shift(2)).toEqual(Int16Array.from([10, 20]));
    const capBefore = rb.capacity;
    rb.clear();
    expect(rb.length).toBe(0);
    expect(rb.capacity).toBe(capBefore);
    expect(Array.from(rb.toInt16Array())).toEqual([]);

    rb.push(Int16Array.from([99, 100, 101]));
    expect(rb.length).toBe(3);
    expect(Array.from(rb.shift(10))).toEqual([99, 100, 101]);
    expect(rb.length).toBe(0);
  });

  it('preserves FIFO order when growing from a wrapped state', () => {
    const rb = new Int16RingBuffer(4, 32);
    rb.push(Int16Array.from([1, 2, 3, 4]));
    expect(Array.from(rb.shift(2))).toEqual([1, 2]);
    // Write wraps to index 0..1
    rb.push(Int16Array.from([5, 6]));
    // Trigger growth while head is at index 2
    rb.push(Int16Array.from([7, 8, 9, 10, 11]));
    expect(rb.length).toBe(9);
    expect(Array.from(rb.toInt16Array())).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('truncates to empty when per-push maxSamples is 0', () => {
    const rb = new Int16RingBuffer(4);
    rb.push(Int16Array.from([1, 2, 3]));
    rb.push(Int16Array.from([4, 5]), 0);
    expect(rb.length).toBe(0);
    expect(Array.from(rb.toInt16Array())).toEqual([]);
  });

  it('drains 1,500 Opus-sized frames across wrap boundaries with zero subarray or slice view allocations', () => {
    const frameSamples = 320;
    const totalFrames = 1_500;
    // Use a capacity that is not a multiple of 320 so shifts repeatedly cross the tail boundary.
    const rb = new Int16RingBuffer(1_000, 1_000);
    const input = new Int16Array(frameSamples);
    const reusableFrame = new Int16Array(frameSamples);

    const subarraySpy = vi.spyOn(Int16Array.prototype, 'subarray');
    const sliceSpy = vi.spyOn(Int16Array.prototype, 'slice');
    try {
      let expectedSeq = 0;
      let writeSeq = 0;
      for (let f = 0; f < totalFrames; f += 1) {
        for (let i = 0; i < frameSamples; i += 1) {
          input[i] = (writeSeq++) & 0x7fff;
        }
        rb.push(input);
        const read = rb.shiftInto(reusableFrame, frameSamples);
        expect(read).toBe(frameSamples);
        for (let i = 0; i < frameSamples; i += 1) {
          if (reusableFrame[i] !== ((expectedSeq++) & 0x7fff)) {
            throw new Error(`Sample mismatch at frame=${f}, index=${i}`);
          }
        }
      }
      expect(subarraySpy).not.toHaveBeenCalled();
      expect(sliceSpy).not.toHaveBeenCalled();
      expect(rb.length).toBe(0);
    } finally {
      subarraySpy.mockRestore();
      sliceSpy.mockRestore();
    }
  });
});
