/**
 * Dependency-free FIFO ring buffer backed by an `Int16Array`.
 *
 * Designed for 16 kHz PCM streaming in iOS WKWebView to avoid boxed `number[]`
 * allocations and repeated `Array.splice` shifts on the audio hot path.
 * When `maxCapacity` is finite, pushes beyond `maxCapacity` overwrite/drop the
 * oldest samples; when omitted (or `Infinity`), backing storage grows on demand.
 */
export class Int16RingBuffer {
  private buf: Int16Array;
  private head = 0;
  private size = 0;
  private readonly maxCapacity: number;

  constructor(initialCapacity = 16_384, maxCapacity = Number.POSITIVE_INFINITY) {
    const safeMax = Number.isFinite(maxCapacity) && maxCapacity > 0
      ? Math.max(1, Math.trunc(maxCapacity))
      : Number.POSITIVE_INFINITY;
    const rawInitial = Number.isFinite(initialCapacity) && initialCapacity > 0
      ? Math.max(1, Math.trunc(initialCapacity))
      : 16_384;
    const clampedInitial = Math.min(rawInitial, safeMax);
    this.buf = new Int16Array(clampedInitial);
    this.maxCapacity = safeMax;
  }

  get length(): number {
    return this.size;
  }

  get capacity(): number {
    return this.buf.length;
  }

  /**
   * Append `samples` in FIFO order.
   * If `maxSamples` (or the instance's `maxCapacity`) is exceeded, only the
   * newest samples up to the effective cap are retained.
   */
  push(samples: Int16Array, maxSamples?: number): void {
    const len = samples.length;
    if (len === 0) return;

    const effectiveCap = maxSamples !== undefined && Number.isFinite(maxSamples)
      ? Math.min(this.maxCapacity, Math.max(0, Math.trunc(maxSamples)))
      : this.maxCapacity;

    if (effectiveCap <= 0) {
      this.clear();
      return;
    }

    if (len >= effectiveCap) {
      this.ensureCapacity(effectiveCap);
      this.buf.set(samples.subarray(len - effectiveCap), 0);
      this.head = 0;
      this.size = effectiveCap;
      return;
    }

    const needed = this.size + len;
    if (needed > effectiveCap) {
      this.dropOldest(needed - effectiveCap);
    }

    this.ensureCapacity(this.size + len);
    const cap = this.buf.length;
    const writeStart = (this.head + this.size) % cap;
    const firstPart = Math.min(len, cap - writeStart);
    this.buf.set(samples.subarray(0, firstPart), writeStart);
    if (firstPart < len) {
      this.buf.set(samples.subarray(firstPart), 0);
    }
    this.size += len;
  }

  /**
   * Copy and remove up to `count` (default `dest.length`) samples into `dest`
   * without allocating. Returns the number of samples copied.
   */
  shiftInto(dest: Int16Array, count?: number): number {
    const wanted = count !== undefined ? Math.min(Math.max(0, Math.trunc(count)), dest.length) : dest.length;
    const take = Math.min(this.size, wanted);
    if (take <= 0) return 0;

    const cap = this.buf.length;
    const firstPart = Math.min(take, cap - this.head);
    dest.set(this.buf.subarray(this.head, this.head + firstPart), 0);
    if (firstPart < take) {
      dest.set(this.buf.subarray(0, take - firstPart), firstPart);
    }
    this.advanceHead(take);
    return take;
  }

  /** Remove and return up to `count` samples as a new `Int16Array`. */
  shift(count: number): Int16Array {
    const take = Math.min(this.size, Math.max(0, Math.trunc(count)));
    if (take <= 0) return new Int16Array(0);
    const out = new Int16Array(take);
    this.shiftInto(out, take);
    return out;
  }

  /** Return a contiguous copy of all buffered samples in FIFO order without removing them. */
  toInt16Array(): Int16Array {
    if (this.size === 0) return new Int16Array(0);
    const out = new Int16Array(this.size);
    const cap = this.buf.length;
    const firstPart = Math.min(this.size, cap - this.head);
    out.set(this.buf.subarray(this.head, this.head + firstPart), 0);
    if (firstPart < this.size) {
      out.set(this.buf.subarray(0, this.size - firstPart), firstPart);
    }
    return out;
  }

  /** Copy all buffered samples in FIFO order and clear the buffer. */
  drainToInt16Array(): Int16Array {
    if (this.size === 0) return new Int16Array(0);
    const out = this.toInt16Array();
    this.clear();
    return out;
  }

  /** Drop all buffered samples while retaining the backing `Int16Array` for reuse. */
  clear(): void {
    this.head = 0;
    this.size = 0;
  }

  private dropOldest(count: number): void {
    const drop = Math.min(this.size, Math.max(0, count));
    if (drop <= 0) return;
    this.advanceHead(drop);
  }

  private advanceHead(count: number): void {
    this.size -= count;
    if (this.size === 0) {
      this.head = 0;
    } else {
      this.head = (this.head + count) % this.buf.length;
    }
  }

  private ensureCapacity(minCapacity: number): void {
    if (minCapacity <= this.buf.length) return;
    let nextCap = this.buf.length;
    while (nextCap < minCapacity) {
      nextCap *= 2;
    }
    if (Number.isFinite(this.maxCapacity)) {
      nextCap = Math.min(nextCap, this.maxCapacity);
    }
    const nextBuf = new Int16Array(nextCap);
    if (this.size > 0) {
      const cap = this.buf.length;
      const firstPart = Math.min(this.size, cap - this.head);
      nextBuf.set(this.buf.subarray(this.head, this.head + firstPart), 0);
      if (firstPart < this.size) {
        nextBuf.set(this.buf.subarray(0, this.size - firstPart), firstPart);
      }
    }
    this.buf = nextBuf;
    this.head = 0;
  }
}
