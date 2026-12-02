import type { ReadonlyInt32Array, ReadonlyUint32Array } from '../mem/readonly.js';
import type { ChangeSet } from './change-set.js';

// SelectionSet (plan §3.2, §4.3): struct-of-arrays ranges, frozen and copy-on-write per transaction.
// Ranges are sorted by `from` and merged when they overlap, or touch with one of them empty
// (adjacent non-empty ranges stay separate, as Select All Occurrences of `a.a.` needs). goalCol is a visual cell column
// for vertical motion; -1 means none.

/**
 * Read access to a selection, as handed to plugins.
 * @pluginSurface
 */
export interface SelectionAccessor {
  readonly count: number;
  /** Index of the main range. */
  readonly main: number;
  anchor(i: number): number;
  head(i: number): number;
  from(i: number): number;
  to(i: number): number;
  goalCol(i: number): number;
  isEmpty(i: number): boolean;
  /** Bulk read. Borrowed: valid for the current call only (MEM-4). */
  anchors(): ReadonlyUint32Array;
  heads(): ReadonlyUint32Array;
  goalCols(): ReadonlyInt32Array;
}

/** Cold-path object form of one range. */
export interface SelectionRange {
  readonly anchor: number;
  readonly head: number;
  readonly goalColumn?: number;
}

export class SelectionSet implements SelectionAccessor {
  readonly count: number;
  readonly main: number;
  private readonly _anchor: Uint32Array;
  private readonly _head: Uint32Array;
  private readonly _goal: Int32Array;

  private constructor(anchor: Uint32Array, head: Uint32Array, goal: Int32Array, main: number) {
    this._anchor = anchor;
    this._head = head;
    this._goal = goal;
    this.count = anchor.length;
    this.main = main;
  }

  /** A single cursor. */
  static cursor(pos: number, goalCol = -1): SelectionSet {
    return new SelectionSet(Uint32Array.of(pos), Uint32Array.of(pos), Int32Array.of(goalCol), 0);
  }

  /** A single range. */
  static range(anchor: number, head: number, goalCol = -1): SelectionSet {
    return new SelectionSet(Uint32Array.of(anchor), Uint32Array.of(head), Int32Array.of(goalCol), 0);
  }

  /**
   * Builds a normalized set from parallel arrays (copied). `main` indexes the input; it is tracked
   * through sorting and merging.
   */
  static fromArrays(
    anchors: ArrayLike<number>,
    heads: ArrayLike<number>,
    count: number = anchors.length,
    main: number = count - 1,
    goalCols?: ArrayLike<number>,
  ): SelectionSet {
    if (count <= 0) throw new RangeError('a selection needs at least one range');
    if (main < 0 || main >= count) throw new RangeError(`main index ${main} out of range`);
    const a = new Uint32Array(count);
    const h = new Uint32Array(count);
    const g = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      a[i] = anchors[i]!;
      h[i] = heads[i]!;
      g[i] = goalCols ? goalCols[i]! : -1;
    }
    return normalize(a, h, g, count, main);
  }

  /** Cold: builds a set from range objects. */
  static fromRanges(ranges: readonly SelectionRange[], main = ranges.length - 1): SelectionSet {
    const n = ranges.length;
    const a = new Uint32Array(n);
    const h = new Uint32Array(n);
    const g = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const r = ranges[i]!;
      a[i] = r.anchor;
      h[i] = r.head;
      g[i] = r.goalColumn ?? -1;
    }
    return SelectionSet.fromArrays(a, h, n, main, g);
  }

  /** @hot */
  anchor(i: number): number {
    return this._anchor[i]!;
  }

  /** @hot */
  head(i: number): number {
    return this._head[i]!;
  }

  /** @hot */
  from(i: number): number {
    const a = this._anchor[i]!;
    const h = this._head[i]!;
    return a < h ? a : h;
  }

  /** @hot */
  to(i: number): number {
    const a = this._anchor[i]!;
    const h = this._head[i]!;
    return a > h ? a : h;
  }

  /** @hot */
  goalCol(i: number): number {
    return this._goal[i]!;
  }

  /** @hot */
  isEmpty(i: number): boolean {
    return this._anchor[i] === this._head[i];
  }

  /** @hot */
  anchors(): ReadonlyUint32Array {
    return this._anchor;
  }

  /** @hot */
  heads(): ReadonlyUint32Array {
    return this._head;
  }

  /** @hot */
  goalCols(): ReadonlyInt32Array {
    return this._goal;
  }

  /** Cold: range objects. */
  get ranges(): SelectionRange[] {
    const out: SelectionRange[] = [];
    for (let i = 0; i < this.count; i++) {
      const goal = this._goal[i]!;
      out.push(goal < 0 ? { anchor: this._anchor[i]!, head: this._head[i]! } : { anchor: this._anchor[i]!, head: this._head[i]!, goalColumn: goal });
    }
    return out;
  }

  /**
   * Maps every range through a change set (warm: O(ranges × sections)). Cursors stay before text
   * inserted at their position; non-empty ranges don't grow to include text inserted at their edges.
   * Goal columns are dropped, since the text under them changed.
   */
  map(changes: ChangeSet): SelectionSet {
    if (changes.empty) return this;
    const n = this.count;
    const a = new Uint32Array(n);
    const h = new Uint32Array(n);
    const g = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const anchor = this._anchor[i]!;
      const head = this._head[i]!;
      if (anchor === head) {
        a[i] = h[i] = changes.mapPos(head, -1);
      } else if (anchor < head) {
        a[i] = changes.mapPos(anchor, 1);
        h[i] = Math.max(a[i]!, changes.mapPos(head, -1));
      } else {
        h[i] = changes.mapPos(head, 1);
        a[i] = Math.max(h[i]!, changes.mapPos(anchor, -1));
      }
    }
    return normalize(a, h, g, n, this.main);
  }

  /** True when both sets have the same ranges, goal columns and main index. */
  eq(other: SelectionSet): boolean {
    if (this === other) return true;
    if (this.count !== other.count || this.main !== other.main) return false;
    for (let i = 0; i < this.count; i++) {
      if (this._anchor[i] !== other._anchor[i] || this._head[i] !== other._head[i] || this._goal[i] !== other._goal[i]) return false;
    }
    return true;
  }

  /** Largest position in the set. */
  get max(): number {
    return this.to(this.count - 1);
  }

  /** Cold: JSON form. */
  toJSON(): { ranges: SelectionRange[]; main: number } {
    return { ranges: this.ranges, main: this.main };
  }

  static fromJSON(json: { readonly ranges: readonly SelectionRange[]; readonly main: number }): SelectionSet {
    return SelectionSet.fromRanges(json.ranges, json.main);
  }

  /** @internal Wraps arrays that are already normalized (no copy). */
  static _unsafeFromNormalized(a: Uint32Array, h: Uint32Array, g: Int32Array, main: number): SelectionSet {
    return new SelectionSet(a, h, g, main);
  }
}

let sortKeys: Float64Array = new Float64Array(0);
let sortOrder: Uint32Array = new Uint32Array(0);
const byKey = (x: number, y: number) => sortKeys[x]! - sortKeys[y]! || x - y;

/** Sorts by from and merges overlapping ranges (touching ones when either is empty). Takes ownership of a/h/g. */
function normalize(a: Uint32Array, h: Uint32Array, g: Int32Array, n: number, main: number): SelectionSet {
  let sorted = true;
  for (let i = 1; i < n && sorted; i++) {
    if (Math.min(a[i]!, h[i]!) < Math.min(a[i - 1]!, h[i - 1]!)) sorted = false;
  }
  if (!sorted) {
    if (sortKeys.length < n) {
      sortKeys = new Float64Array(n * 2);
      sortOrder = new Uint32Array(n * 2);
    }
    for (let i = 0; i < n; i++) {
      sortKeys[i] = Math.min(a[i]!, h[i]!);
      sortOrder[i] = i;
    }
    const order = Array.from(sortOrder.subarray(0, n)).sort(byKey);
    const a2 = new Uint32Array(n);
    const h2 = new Uint32Array(n);
    const g2 = new Int32Array(n);
    let newMain = 0;
    for (let i = 0; i < n; i++) {
      const j = order[i]!;
      a2[i] = a[j]!;
      h2[i] = h[j]!;
      g2[i] = g[j]!;
      if (j === main) newMain = i;
    }
    a = a2;
    h = h2;
    g = g2;
    main = newMain;
  }

  // Merge in place.
  let w = 0;
  for (let i = 0; i < n; i++) {
    const ai = a[i]!;
    const hi = h[i]!;
    if (w > 0) {
      const pa = a[w - 1]!;
      const ph = h[w - 1]!;
      const pFrom = pa < ph ? pa : ph;
      const pTo = pa > ph ? pa : ph;
      const from = ai < hi ? ai : hi;
      // Overlapping ranges merge; touching ones merge only when one is a cursor (like CM6/VS Code).
      if (from < pTo || (from === pTo && (ai === hi || pa === ph))) {
        const to = Math.max(pTo, ai > hi ? ai : hi);
        const backward = ph < pa;
        a[w - 1] = backward ? to : pFrom;
        h[w - 1] = backward ? pFrom : to;
        g[w - 1] = -1;
        if (i === main) main = w - 1;
        continue;
      }
    }
    a[w] = ai;
    h[w] = hi;
    g[w] = g[i]!;
    if (i === main) main = w;
    w++;
  }
  if (w < n) {
    a = a.slice(0, w);
    h = h.slice(0, w);
    g = g.slice(0, w);
  }
  return SelectionSet._unsafeFromNormalized(a, h, g, main);
}

/** Builds selections without object literals (plan §3.3). Reusable: finish() resets it. */
export class SelectionBuilder {
  private _a = new Uint32Array(8);
  private _h = new Uint32Array(8);
  private _g = new Int32Array(8);
  private _n = 0;

  get count(): number {
    return this._n;
  }

  /** @hot */
  add(anchor: number, head: number = anchor, goalCol = -1): this {
    if (this._n === this._a.length) this._grow();
    this._a[this._n] = anchor;
    this._h[this._n] = head;
    this._g[this._n] = goalCol;
    this._n++;
    return this;
  }

  /** Normalizes and returns the selection. `main` indexes the added ranges; default the last. */
  finish(main: number = this._n - 1): SelectionSet {
    const set = SelectionSet.fromArrays(this._a, this._h, this._n, main, this._g);
    this._n = 0;
    return set;
  }

  clear(): void {
    this._n = 0;
  }

  private _grow(): void {
    const cap = this._a.length * 2;
    // mem-allow: geometric growth
    const a = new Uint32Array(cap);
    a.set(this._a);
    this._a = a;
    // mem-allow: geometric growth
    const h = new Uint32Array(cap);
    h.set(this._h);
    this._h = h;
    // mem-allow: geometric growth
    const g = new Int32Array(cap);
    g.set(this._g);
    this._g = g;
  }
}
