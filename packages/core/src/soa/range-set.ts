import type { ChangeSet } from '../state/change-set.js';

// RangeSet (plan §3.2): decorations and token spans as an immutable two-level tree.
// - A chunk holds up to CHUNK_RANGES ranges: from/to relative to the chunk base (its first `from`)
//   and a 16-bit value id (styleId or scopeId), in parallel typed arrays.
// - A block holds up to BLOCK_CHUNKS chunks with bases relative to the block base, plus a running
//   max of chunk ends so cursors binary-search to a position.
// - The set holds absolute block bases and the running max of block ends.
// Mapping through a change shares untouched blocks (shifting only their base in the small top-level
// arrays) and, inside a touched block, shares untouched chunks; only touched chunks are rewritten.
// So an edit allocates O(blocks + BLOCK_CHUNKS + touched ranges), not O(ranges) or O(chunks).
// Ranges are sorted by `from`.

export const CHUNK_RANGES = 256;
export const BLOCK_CHUNKS = 64;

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

export class RangeBlock {
  /** @internal */
  constructor(
    readonly chunks: readonly RangeChunk[],
    /** Chunk bases relative to the block base (bases[0] is 0). */
    readonly bases: Float64Array,
    /** Running max of chunk ends, relative to the block base. */
    readonly reach: Float64Array,
    readonly size: number,
  ) {}

  /** Largest `to` in the block, relative to the block base. */
  get maxTo(): number {
    return this.reach[this.reach.length - 1]!;
  }
}

export class RangeSet {
  static readonly empty = new RangeSet([], new Float64Array(0), new Float64Array(0), 0);

  /** @internal */
  constructor(
    readonly blocks: readonly RangeBlock[],
    /** Absolute base offset per block (the block's first `from`). */
    readonly bases: Float64Array,
    /** Running max of absolute block ends. */
    readonly reach: Float64Array,
    readonly size: number,
  ) {}

  get chunkCount(): number {
    let n = 0;
    for (let k = 0; k < this.blocks.length; k++) n += this.blocks[k]!.chunks.length;
    return n;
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
    // [fromA, toA, fromB, toB] per change; the delta after change c is toB - toA.
    const idx = changes._changeIndex();
    const nChanges = idx.length >> 2;
    const w = mapWriter;
    w.begin(this.blocks.length + 4);
    let ci = 0;
    let run = 0; // mapped ranges pending from the current run of touched chunks
    for (let k = 0; k < this.blocks.length; k++) {
      const blk = this.blocks[k]!;
      const bBase = this.bases[k]!;
      while (ci < nChanges && idx[ci * 4 + 1]! < bBase) ci++;
      if (ci >= nChanges || idx[ci * 4]! > bBase + blk.maxTo) {
        if (run > 0) run = flushRun(run, w);
        w.block(blk, bBase + (ci === 0 ? 0 : idx[ci * 4 - 1]! - idx[ci * 4 - 3]!));
        continue;
      }
      for (let j = 0; j < blk.chunks.length; j++) {
        const chunk = blk.chunks[j]!;
        const cBase = bBase + blk.bases[j]!;
        while (ci < nChanges && idx[ci * 4 + 1]! < cBase) ci++;
        if (ci < nChanges && idx[ci * 4]! <= cBase + chunk.maxTo) {
          run = mapChunkInto(chunk, cBase, changes, run);
        } else {
          if (run > 0) run = flushRun(run, w);
          w.chunk(chunk, cBase + (ci === 0 ? 0 : idx[ci * 4 - 1]! - idx[ci * 4 - 3]!));
        }
      }
    }
    if (run > 0) flushRun(run, w);
    return w.finish();
  }

  /** Cold: all ranges as objects. */
  toArray(): { from: number; to: number; value: number }[] {
    const out: { from: number; to: number; value: number }[] = [];
    const c = this.cursor(0);
    while (c.next()) out.push({ from: c.from, to: c.to, value: c.valueId });
    return out;
  }
}

/** Appends chunks and whole blocks in document order and assembles a RangeSet. */
class SetWriter {
  private _blocks: RangeBlock[] = [];
  private _bases = new Float64Array(16);
  private _reach = new Float64Array(16);
  private _nb = 0;
  private _max = -1;
  private _size = 0;
  private readonly _pendChunks: RangeChunk[] = [];
  private readonly _pendBases = new Float64Array(BLOCK_CHUNKS);

  begin(blockCapacity: number): void {
    if (this._bases.length < blockCapacity) {
      this._bases = new Float64Array(blockCapacity);
      this._reach = new Float64Array(blockCapacity);
    }
  }

  chunk(c: RangeChunk, absBase: number): void {
    if (this._pendChunks.length === BLOCK_CHUNKS) this._flushBlock();
    this._pendBases[this._pendChunks.length] = absBase;
    this._pendChunks.push(c);
  }

  block(b: RangeBlock, absBase: number): void {
    this._flushBlock();
    this._append(b, absBase);
  }

  finish(): RangeSet {
    this._flushBlock();
    const n = this._nb;
    const set = n === 0 ? RangeSet.empty : new RangeSet(this._blocks, this._bases.slice(0, n), this._reach.slice(0, n), this._size);
    this._blocks = [];
    this._nb = 0;
    this._max = -1;
    this._size = 0;
    return set;
  }

  private _flushBlock(): void {
    const pend = this._pendChunks;
    const n = pend.length;
    if (n === 0) return;
    const base = this._pendBases[0]!;
    const bases = new Float64Array(n);
    const reach = new Float64Array(n);
    let max = -1;
    let size = 0;
    for (let i = 0; i < n; i++) {
      const rel = this._pendBases[i]! - base;
      bases[i] = rel;
      const end = rel + pend[i]!.maxTo;
      if (end > max) max = end;
      reach[i] = max;
      size += pend[i]!.count;
    }
    const block = new RangeBlock(pend.slice(), bases, reach, size);
    pend.length = 0;
    this._append(block, base);
  }

  private _append(b: RangeBlock, absBase: number): void {
    if (this._nb === this._bases.length) {
      const bases = new Float64Array(this._nb * 2);
      bases.set(this._bases);
      this._bases = bases;
      const reach = new Float64Array(this._nb * 2);
      reach.set(this._reach);
      this._reach = reach;
    }
    const end = absBase + b.maxTo;
    if (end > this._max) this._max = end;
    this._bases[this._nb] = absBase;
    this._reach[this._nb] = this._max;
    this._nb++;
    this._blocks.push(b);
    this._size += b.size;
  }
}

/** Builds a chunk from absolute ranges src[start..start+n) (through `order` when given). */
function makeChunk(
  srcFrom: Float64Array,
  srcTo: Float64Array,
  srcValue: Uint16Array,
  order: Uint32Array | null,
  start: number,
  n: number,
): { chunk: RangeChunk; base: number } {
  const first = order ? order[start]! : start;
  const base = srcFrom[first]!;
  const from = new Int32Array(n);
  const to = new Int32Array(n);
  const value = new Uint16Array(n);
  let maxTo = 0;
  for (let i = 0; i < n; i++) {
    const s = order ? order[start + i]! : start + i;
    from[i] = srcFrom[s]! - base;
    const t = srcTo[s]! - base;
    to[i] = t;
    if (t > maxTo) maxTo = t;
    value[i] = srcValue[s]!;
  }
  made.chunk = new RangeChunk(from, to, value, maxTo);
  made.base = base;
  return made;
}

const made = { chunk: null as unknown as RangeChunk, base: 0 };

// Scratch for RangeSet.map. Ranges mapped with mixed assoc can reorder inside an edited region
// (a point at a replaced range's end maps before a range starting there), so each run of touched
// chunks is collected here and stable-sorted when needed before rebuilding.
const mapWriter = new SetWriter();
let runFrom = new Float64Array(1024);
let runTo = new Float64Array(1024);
let runValue = new Uint16Array(1024);
let runOrder = new Uint32Array(1024);

function ensureRun(n: number): void {
  if (n <= runFrom.length) return;
  let cap = runFrom.length;
  while (cap < n) cap *= 2;
  const f = new Float64Array(cap);
  f.set(runFrom);
  runFrom = f;
  const t = new Float64Array(cap);
  t.set(runTo);
  runTo = t;
  const v = new Uint16Array(cap);
  v.set(runValue);
  runValue = v;
  runOrder = new Uint32Array(cap);
}

function mapChunkInto(chunk: RangeChunk, base: number, changes: ChangeSet, at: number): number {
  ensureRun(at + chunk.count);
  for (let i = 0; i < chunk.count; i++) {
    const f = base + chunk.from[i]!;
    const t = base + chunk.to[i]!;
    if (f === t) {
      const p = changes.mapPos(f, -1);
      runFrom[at] = p;
      runTo[at] = p;
    } else {
      const nf = changes.mapPos(f, 1);
      const nt = changes.mapPos(t, -1);
      if (nt <= nf) continue;
      runFrom[at] = nf;
      runTo[at] = nt;
    }
    runValue[at++] = chunk.value[i]!;
  }
  return at;
}

const byRunFrom = (a: number, b: number) => runFrom[a]! - runFrom[b]! || a - b;

/** Writes the pending run as chunks (sorted by from) and returns 0. */
function flushRun(n: number, w: SetWriter): number {
  let sorted = true;
  for (let i = 1; i < n && sorted; i++) sorted = runFrom[i]! >= runFrom[i - 1]!;
  let order: Uint32Array | null = null;
  if (!sorted) {
    order = runOrder.subarray(0, n); // mem-allow: cold path, only when mapping reordered ranges
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort(byRunFrom);
  }
  for (let s = 0; s < n; s += CHUNK_RANGES) {
    const m = makeChunk(runFrom, runTo, runValue, order, s, n - s < CHUNK_RANGES ? n - s : CHUNK_RANGES);
    w.chunk(m.chunk, m.base);
  }
  return 0;
}

/** Reusable cursor (MEM-3): `while (c.next()) use(c.from, c.to, c.valueId)`. */
export class RangeCursor {
  from = 0;
  to = 0;
  valueId = 0;
  private _set: RangeSet = RangeSet.empty;
  private _block = 0;
  private _chunk = 0;
  private _index = -1;
  private _min = 0;

  /** @hot */
  reset(set: RangeSet, from: number): void {
    this._set = set;
    this._min = from;
    // Binary search on the running max of ends: first block, then first chunk, that reach `from`.
    let lo = 0;
    let hi = set.reach.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (set.reach[mid]! < from) lo = mid + 1;
      else hi = mid;
    }
    this._block = lo;
    this._chunk = 0;
    this._index = -1;
    if (lo < set.blocks.length) {
      const reach = set.blocks[lo]!.reach;
      const rel = from - set.bases[lo]!;
      let a = 0;
      let b = reach.length;
      while (a < b) {
        const mid = (a + b) >>> 1;
        if (reach[mid]! < rel) a = mid + 1;
        else b = mid;
      }
      this._chunk = a;
    }
  }

  /** @hot Advances to the next range ending at or after the start position. */
  next(): boolean {
    const set = this._set;
    while (this._block < set.blocks.length) {
      const blk = set.blocks[this._block]!;
      while (this._chunk < blk.chunks.length) {
        const chunk = blk.chunks[this._chunk]!;
        const base = set.bases[this._block]! + blk.bases[this._chunk]!;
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
      this._block++;
      this._chunk = 0;
    }
    return false;
  }
}

/**
 * Writes ranges straight into struct-of-arrays chunks (plan §3.3). Ranges must be added in
 * ascending `from` order. Reusable: finish() resets it.
 */
/** @cold */
function unorderedRange(from: number, to: number): never {
  throw new RangeError(`ranges must be added in ascending order with to >= from (${from}-${to})`);
}

export class RangeSetBuilder {
  private _from = new Float64Array(CHUNK_RANGES);
  private _to = new Float64Array(CHUNK_RANGES);
  private _value = new Uint16Array(CHUNK_RANGES);
  private _n = 0;
  private _last = -Infinity;
  private readonly _writer = new SetWriter();

  /** @hot */
  add(from: number, to: number, valueId: number): this {
    if (from < this._last || to < from) unorderedRange(from, to);
    this._last = from;
    this._from[this._n] = from;
    this._to[this._n] = to;
    this._value[this._n] = valueId;
    if (++this._n === CHUNK_RANGES) this._flush();
    return this;
  }

  finish(): RangeSet {
    this._flush();
    this._last = -Infinity;
    return this._writer.finish();
  }

  private _flush(): void {
    if (this._n === 0) return;
    const m = makeChunk(this._from, this._to, this._value, null, 0, this._n);
    this._writer.chunk(m.chunk, m.base);
    this._n = 0;
  }
}
