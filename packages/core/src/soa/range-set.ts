import type { ChangeSet } from '../state/change-set.js';

// RangeSet (plan §3.2): decorations and token spans as immutable chunks of up to CHUNK_RANGES ranges.
// Each chunk stores from/to relative to its base and a 16-bit value id (styleId or scopeId), in
// parallel typed arrays. The set holds a sorted chunk array plus absolute bases, so mapping through a
// change shifts the bases of untouched chunks (sharing the chunks) and rewrites only touched ones.
// Ranges are sorted by `from`.

export const CHUNK_RANGES = 256;

export class RangeChunk {
  constructor(
    readonly from: Int32Array,
    readonly to: Int32Array,
    readonly value: Uint16Array,
    /** Largest `to` in the chunk, relative to the base. */
    readonly maxTo: number,
  ) {}

  get count(): number {
    return this.from.length;
  }
}

export class RangeSet {
  static readonly empty = new RangeSet([], new Float64Array(0), 0);

  /** @internal */
  constructor(
    readonly chunks: readonly RangeChunk[],
    /** Absolute base offset per chunk. */
    readonly bases: Float64Array,
    readonly size: number,
  ) {}

  get chunkCount(): number {
    return this.chunks.length;
  }

  /** Returns a cursor over ranges ending at or after `from`. Pass `out` to reuse one (MEM-7). */
  cursor(from = 0, out?: RangeCursor): RangeCursor {
    const c = out ?? new RangeCursor();
    c.reset(this, from);
    return c;
  }

  /**
   * Maps the set through a change. Range starts map with assoc 1 and ends with assoc -1, so a mark
   * doesn't grow to include text typed at its edges; non-empty ranges that collapse are dropped.
   * Point ranges (from === to) map with assoc -1.
   */
  map(changes: ChangeSet): RangeSet {
    if (changes.empty || this.size === 0) return this;
    // Flatten the change list once: old-coordinate bounds and the cumulative delta after each change.
    const cFrom: number[] = [];
    const cTo: number[] = [];
    const cDeltaAfter: number[] = [];
    let delta = 0;
    changes.iterChanges((fromA, toA, fromB, toB) => {
      delta += toB - fromB - (toA - fromA);
      cFrom.push(fromA);
      cTo.push(toA);
      cDeltaAfter.push(delta);
    });
    const nChanges = cFrom.length;

    const chunks: RangeChunk[] = [];
    const bases: number[] = [];
    let size = 0;
    let ci = 0;
    const b = new RangeSetBuilder();
    for (let k = 0; k < this.chunks.length; k++) {
      const chunk = this.chunks[k]!;
      const base = this.bases[k]!;
      const lo = base + chunk.from[0]!;
      const hi = base + chunk.maxTo;
      while (ci < nChanges && cTo[ci]! < lo) ci++;
      const before = ci === 0 ? 0 : cDeltaAfter[ci - 1]!;
      if (ci >= nChanges || cFrom[ci]! > hi) {
        chunks.push(chunk);
        bases.push(base + before);
        size += chunk.count;
        continue;
      }
      // Touched: rewrite this chunk's ranges.
      for (let i = 0; i < chunk.count; i++) {
        const f = base + chunk.from[i]!;
        const t = base + chunk.to[i]!;
        if (f === t) {
          const p = changes.mapPos(f, -1);
          b.add(p, p, chunk.value[i]!);
        } else {
          const nf = changes.mapPos(f, 1);
          const nt = changes.mapPos(t, -1);
          if (nt > nf) b.add(nf, nt, chunk.value[i]!);
        }
      }
      const part = b.finish();
      for (let j = 0; j < part.chunks.length; j++) {
        chunks.push(part.chunks[j]!);
        bases.push(part.bases[j]!);
        size += part.chunks[j]!.count;
      }
    }
    return new RangeSet(chunks, Float64Array.from(bases), size);
  }

  /** Cold: all ranges as objects. */
  toArray(): { from: number; to: number; value: number }[] {
    const out: { from: number; to: number; value: number }[] = [];
    const c = this.cursor(0);
    while (c.next()) out.push({ from: c.from, to: c.to, value: c.valueId });
    return out;
  }
}

/** Reusable cursor (MEM-3): `while (c.next()) use(c.from, c.to, c.valueId)`. */
export class RangeCursor {
  from = 0;
  to = 0;
  valueId = 0;
  private _set: RangeSet = RangeSet.empty;
  private _chunk = 0;
  private _index = -1;
  private _min = 0;

  /** @hot */
  reset(set: RangeSet, from: number): void {
    this._set = set;
    this._min = from;
    // Skip whole chunks that end before `from`.
    let k = 0;
    while (k < set.chunks.length && set.bases[k]! + set.chunks[k]!.maxTo < from) k++;
    this._chunk = k;
    this._index = -1;
  }

  /** @hot Advances to the next range ending at or after the start position. */
  next(): boolean {
    const set = this._set;
    while (this._chunk < set.chunks.length) {
      const chunk = set.chunks[this._chunk]!;
      const base = set.bases[this._chunk]!;
      while (++this._index < chunk.count) {
        const t = base + chunk.to[this._index]!;
        if (t >= this._min) {
          this.from = base + chunk.from[this._index]!;
          this.to = t;
          this.valueId = chunk.value[this._index]!;
          return true;
        }
      }
      this._chunk++;
      this._index = -1;
    }
    return false;
  }
}

/**
 * Writes ranges straight into struct-of-arrays chunks (plan §3.3). Ranges must be added in
 * ascending `from` order. Reusable: finish() resets it.
 */
export class RangeSetBuilder {
  private _from = new Float64Array(CHUNK_RANGES);
  private _to = new Float64Array(CHUNK_RANGES);
  private _value = new Uint16Array(CHUNK_RANGES);
  private _n = 0;
  private _last = -Infinity;
  private _chunks: RangeChunk[] = [];
  private _bases: number[] = [];
  private _size = 0;

  /** @hot */
  add(from: number, to: number, valueId: number): this {
    if (from < this._last || to < from) {
      throw new RangeError(`ranges must be added in ascending order with to >= from (${from}-${to})`);
    }
    this._last = from;
    this._from[this._n] = from;
    this._to[this._n] = to;
    this._value[this._n] = valueId;
    if (++this._n === CHUNK_RANGES) this._flush();
    return this;
  }

  finish(): RangeSet {
    this._flush();
    const set = this._size === 0 ? RangeSet.empty : new RangeSet(this._chunks, Float64Array.from(this._bases), this._size);
    this._chunks = [];
    this._bases = [];
    this._size = 0;
    this._last = -Infinity;
    return set;
  }

  private _flush(): void {
    const n = this._n;
    if (n === 0) return;
    const base = this._from[0]!;
    const from = new Int32Array(n);
    const to = new Int32Array(n);
    let maxTo = 0;
    for (let i = 0; i < n; i++) {
      from[i] = this._from[i]! - base;
      const t = this._to[i]! - base;
      to[i] = t;
      if (t > maxTo) maxTo = t;
    }
    this._chunks.push(new RangeChunk(from, to, this._value.slice(0, n), maxTo));
    this._bases.push(base);
    this._size += n;
    this._n = 0;
  }
}
