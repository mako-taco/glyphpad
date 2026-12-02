// Struct-of-arrays row table (plan §3.2): one slot per visible row (plus overscan), indexed by
// rowSlot, which is also the row's index in the GPU row-offset texture. Slots are recycled through a
// free list as rows scroll in and out; the visible line window maps lines to slots without
// allocating.

/** The row must be laid out again. */
export const ROW_DIRTY = 1;
/** The row's line is longer than LONG_LINE and is laid out as a column window. */
export const ROW_LONG = 2;
/** The row's GPU row-offset texel must be uploaded. */
export const ROW_TEXEL_DIRTY = 4;

export class RowTable {
  capacity = 0;
  live = 0;
  /** Line number, or -1 for a free slot. */
  line = new Int32Array(0);
  /** Line start offset when laid out. */
  from = new Int32Array(0);
  /** First column laid out (0 unless ROW_LONG). */
  colBase = new Int32Array(0);
  /** End of the laid-out column window (exclusive); NO_LIMIT when the whole line is laid out. */
  colEnd = new Int32Array(0);
  /** Total columns of the line, when known (-1 otherwise). */
  cols = new Int32Array(0);
  /** Instance storage: start, capacity and used count in the instance streams (-1 start = none). */
  instStart = new Int32Array(0);
  instCap = new Int32Array(0);
  instCount = new Int32Array(0);
  flags = new Uint8Array(0);

  private _free = new Int32Array(0);
  private _freeCount = 0;

  /** Visible window: lines [first, first + rows) map to `_win[line - first]` (-1 = no slot yet). */
  first = 0;
  rows = 0;
  private _win = new Int32Array(0);
  private _winNext = new Int32Array(0);

  /** Slots released by the last window or remap call, for the caller to free their storage. */
  released = new Int32Array(0);
  releasedCount = 0;

  constructor(initialCapacity = 64) {
    this._grow(initialCapacity);
  }

  /** @hot Slot showing `line`, or -1. */
  slotOf(line: number): number {
    const i = line - this.first;
    return i >= 0 && i < this.rows ? this._win[i]! : -1;
  }

  /**
   * @hot Takes a free slot for `line` (layout state reset, ROW_DIRTY set). The slot keeps its
   * instance storage: a slot released and re-acquired in one frame reuses it for the new line, so
   * only slots still free when `released` is processed give their storage back.
   */
  acquire(line: number): number {
    if (this._freeCount === 0) this._grow(this.capacity * 2);
    const s = this._free[--this._freeCount]!;
    this.line[s] = line;
    this.from[s] = -1;
    this.colBase[s] = 0;
    this.colEnd[s] = 0;
    this.cols[s] = -1;
    this.flags[s] = ROW_DIRTY | ROW_TEXEL_DIRTY;
    this.live++;
    return s;
  }

  /** @hot */
  private _release(s: number): void {
    this.line[s] = -1;
    this.flags[s] = ROW_TEXEL_DIRTY;
    this._free[this._freeCount++] = s;
    this.live--;
    if (this.releasedCount === this.released.length) this._growReleased();
    this.released[this.releasedCount++] = s;
  }

  /**
   * @hot Moves the window to lines [first, first + rows): rows that stay keep their slots, rows that
   * leave are released (listed in `released`), and new rows get slots. Returns the number of new rows.
   */
  setWindow(first: number, rows: number): number {
    if (rows > this._winNext.length) this._growWindow(rows);
    const next = this._winNext;
    for (let i = 0; i < rows; i++) next[i] = -1;
    for (let i = 0; i < this.rows; i++) {
      const s = this._win[i]!;
      if (s < 0) continue;
      const j = this.first + i - first;
      if (j >= 0 && j < rows) next[j] = s;
      else this._release(s);
    }
    let added = 0;
    for (let i = 0; i < rows; i++) {
      if (next[i]! < 0) {
        next[i] = this.acquire(first + i);
        added++;
      }
    }
    this._winNext = this._win;
    this._win = next;
    this.first = first;
    this.rows = rows;
    return added;
  }

  /**
   * @hot Rebuilds the window mapping after slot lines changed (document edits): each window line
   * keeps one slot, duplicates and lines outside the window are released, and gaps get new slots.
   */
  rebuildWindow(): void {
    const win = this._win;
    for (let i = 0; i < this.rows; i++) win[i] = -1;
    for (let s = 0; s < this.capacity; s++) {
      const line = this.line[s]!;
      if (line < 0) continue;
      const i = line - this.first;
      if (i >= 0 && i < this.rows && win[i]! < 0) win[i] = s;
      else this._release(s);
    }
    for (let i = 0; i < this.rows; i++) if (win[i]! < 0) win[i] = this.acquire(this.first + i);
  }

  /** @hot Marks every live slot dirty (theme, metrics or atlas reset). */
  invalidateAll(): void {
    for (let s = 0; s < this.capacity; s++) if (this.line[s]! >= 0) this.flags[s] = this.flags[s]! | ROW_DIRTY;
  }

  /** @cold Forgets every slot's instance storage (after the instance streams were reset). */
  dropStorage(): void {
    this.instStart.fill(-1);
    this.instCap.fill(0);
    this.instCount.fill(0);
  }

  /** @hot Releases every slot (context restore, destroy). */
  clear(): void {
    for (let s = 0; s < this.capacity; s++) if (this.line[s]! >= 0) this._release(s);
    for (let i = 0; i < this.rows; i++) this._win[i] = -1;
    this.rows = 0;
  }

  /** @cold */
  private _grow(n: number): void {
    const old = this.capacity;
    const grow32 = (a: Int32Array): Int32Array<ArrayBuffer> => {
      const b = new Int32Array(n);
      b.set(a);
      return b;
    };
    this.line = grow32(this.line);
    this.line.fill(-1, old);
    this.from = grow32(this.from);
    this.colBase = grow32(this.colBase);
    this.colEnd = grow32(this.colEnd);
    this.cols = grow32(this.cols);
    this.instStart = grow32(this.instStart);
    this.instStart.fill(-1, old);
    this.instCap = grow32(this.instCap);
    this.instCount = grow32(this.instCount);
    const flags = new Uint8Array(n);
    flags.set(this.flags);
    this.flags = flags;
    const free = new Int32Array(n);
    free.set(this._free.subarray(0, this._freeCount));
    for (let s = n - 1; s >= old; s--) free[this._freeCount++] = s;
    this._free = free;
    this.capacity = n;
  }

  /** @cold */
  private _growWindow(n: number): void {
    const win = new Int32Array(n);
    win.set(this._win.subarray(0, this.rows));
    this._win = win;
    this._winNext = new Int32Array(n);
  }

  /** @cold */
  private _growReleased(): void {
    const r = new Int32Array(Math.max(16, this.released.length * 2));
    r.set(this.released);
    this.released = r;
  }
}
