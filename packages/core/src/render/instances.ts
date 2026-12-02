// CPU staging for the glyph instance streams (plan §7.2, §7.3): three non-interleaved Uint32
// streams that mirror their GPU buffers one to one, managed as row-slot allocations by a slab
// allocator with power-of-two size classes. Changes are tracked as dirty runs per stream and merged
// (bridging gaps of MERGE_GAP instances or fewer) into one upload per run (§3.4).

export const STREAM_CELL = 0;
export const STREAM_GLYPH = 1;
export const STREAM_FG = 2;
export const STREAM_COUNT = 3;

export const MIN_CLASS = 32;
export const MAX_CLASS = 16384;
const CLASS_COUNT = 10; // 32 … 16384
export const MERGE_GAP = 64;

/** @hot Size-class index for `n` instances. */
function classIndex(n: number): number {
  let c = 0;
  let size = MIN_CLASS;
  while (size < n) {
    size *= 2;
    c++;
  }
  return c;
}

/** @cold */
function tooManyInstances(n: number): never {
  throw new RangeError(`row of ${n} instances exceeds ${MAX_CLASS}`);
}

export class InstanceStreams {
  capacity: number;
  /** Bump pointer: instances in [0, top) have been handed out; draws cover [0, top). */
  top = 0;
  cell: Uint32Array;
  glyph: Uint32Array;
  fg: Uint32Array;
  /** Set when the arrays were reallocated: the GPU buffers need a full `bufferData`. */
  resized = true;

  private readonly _free: Int32Array[] = [];
  private readonly _freeCount = new Int32Array(CLASS_COUNT);
  /** Dirty runs per stream: [start, end) pairs, unsorted until `mergeRuns`. */
  private readonly _runs: Int32Array[] = [];
  private readonly _runCount = new Int32Array(STREAM_COUNT);
  /** Merged runs for the stream last passed to `mergeRuns`. */
  merged = new Int32Array(64);
  mergedCount = 0;

  constructor(initialCapacity = 8192) {
    this.capacity = initialCapacity;
    this.cell = new Uint32Array(initialCapacity);
    this.glyph = new Uint32Array(initialCapacity);
    this.fg = new Uint32Array(initialCapacity);
    for (let c = 0; c < CLASS_COUNT; c++) this._free.push(new Int32Array(16));
    for (let s = 0; s < STREAM_COUNT; s++) this._runs.push(new Int32Array(64));
  }

  /** @hot Capacity of the allocation that `alloc(n)` returns. */
  static classSize(n: number): number {
    return MIN_CLASS << classIndex(n);
  }

  /** @hot Allocates room for `n` instances (rounded up to its size class); returns the start. */
  alloc(n: number): number {
    if (n > MAX_CLASS) return tooManyInstances(n);
    const c = classIndex(n);
    if (this._freeCount[c]! > 0) return this._free[c]![--this._freeCount[c]!]!;
    const size = MIN_CLASS << c;
    if (this.top + size > this.capacity) this._grow(this.top + size);
    const start = this.top;
    this.top += size;
    return start;
  }

  /**
   * @hot Frees an allocation. Its first `used` instances get glyph 0 (drawn as nothing), so stale
   * instances never show through before the slot is reused.
   */
  free(start: number, cap: number, used: number): void {
    const c = classIndex(cap);
    const list = this._free[c]!;
    if (this._freeCount[c] === list.length) this._growFree(c);
    this._free[c]![this._freeCount[c]!++] = start;
    if (used > 0) {
      this.glyph.fill(0, start, start + used);
      this.markDirty(STREAM_GLYPH, start, start + used);
    }
  }

  /** @hot Records that [start, end) of `stream` changed. */
  markDirty(stream: number, start: number, end: number): void {
    if (end <= start) return;
    let runs = this._runs[stream]!;
    const n = this._runCount[stream]!;
    if (n > 0 && runs[n * 2 - 1]! + MERGE_GAP >= start && runs[n * 2 - 2]! <= start) {
      if (end > runs[n * 2 - 1]!) runs[n * 2 - 1] = end;
      return;
    }
    if (n * 2 + 2 > runs.length) runs = this._growRuns(stream);
    runs[n * 2] = start;
    runs[n * 2 + 1] = end;
    this._runCount[stream] = n + 1;
  }

  /** @hot Whether `stream` has dirty runs. */
  hasDirty(stream: number): boolean {
    return this._runCount[stream]! > 0;
  }

  /**
   * @hot Sorts and merges the dirty runs of `stream` into `merged` (pairs), bridging gaps of
   * MERGE_GAP instances or fewer, and clears them. Returns the number of merged runs.
   */
  mergeRuns(stream: number): number {
    const runs = this._runs[stream]!;
    const n = this._runCount[stream]!;
    // Insertion sort by start: dirty runs per frame are few and usually already ordered.
    for (let i = 1; i < n; i++) {
      const s = runs[i * 2]!;
      const e = runs[i * 2 + 1]!;
      let j = i - 1;
      while (j >= 0 && runs[j * 2]! > s) {
        runs[j * 2 + 2] = runs[j * 2]!;
        runs[j * 2 + 3] = runs[j * 2 + 1]!;
        j--;
      }
      runs[j * 2 + 2] = s;
      runs[j * 2 + 3] = e;
    }
    // mem-allow: grows geometrically with the run list, then is reused
    if (this.merged.length < n * 2) this.merged = new Int32Array(runs.length);
    let m = 0;
    for (let i = 0; i < n; i++) {
      const s = runs[i * 2]!;
      const e = runs[i * 2 + 1]!;
      if (m > 0 && s <= this.merged[m * 2 - 1]! + MERGE_GAP) {
        if (e > this.merged[m * 2 - 1]!) this.merged[m * 2 - 1] = e;
      } else {
        this.merged[m * 2] = s;
        this.merged[m * 2 + 1] = e;
        m++;
      }
    }
    this._runCount[stream] = 0;
    this.mergedCount = m;
    return m;
  }

  /** @hot Drops all dirty runs (after a full upload). */
  clearDirty(): void {
    for (let s = 0; s < STREAM_COUNT; s++) this._runCount[s] = 0;
  }

  /** @hot Forgets every allocation (all rows are re-laid-out afterwards). */
  reset(): void {
    this.top = 0;
    for (let c = 0; c < CLASS_COUNT; c++) this._freeCount[c] = 0;
    this.glyph.fill(0);
    this.clearDirty();
    this.resized = true;
  }

  /** @cold */
  private _grow(min: number): void {
    let n = this.capacity * 2;
    while (n < min) n *= 2;
    const grow = (a: Uint32Array): Uint32Array<ArrayBuffer> => {
      const b = new Uint32Array(n);
      b.set(a);
      return b;
    };
    this.cell = grow(this.cell);
    this.glyph = grow(this.glyph);
    this.fg = grow(this.fg);
    this.capacity = n;
    this.resized = true;
  }

  /** @cold */
  private _growFree(c: number): void {
    const a = new Int32Array(this._free[c]!.length * 2);
    a.set(this._free[c]!);
    this._free[c] = a;
  }

  /** @cold */
  private _growRuns(stream: number): Int32Array {
    const a = new Int32Array(this._runs[stream]!.length * 2);
    a.set(this._runs[stream]!);
    this._runs[stream] = a;
    return a;
  }
}
