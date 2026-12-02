import { normalizeEol } from '../text/eol.js';
import type { TextBuffer } from '../text/piece-tree.js';

// ChangeSet (plan §4.2): a flat section list against a base length, plus inserted strings.
// sections = [len0, ins0, len1, ins1, ...]. ins === -1 means `len` characters are kept; otherwise
// `len` characters are replaced by inserted[i] (of length ins). Adjacent changes are always merged
// and zero-length kept sections never stored, so equal change sets have equal sections.

export interface ChangeSpec {
  readonly from: number;
  readonly to?: number;
  readonly insert?: string;
}

/** Hoisted callback for iterChanges (MEM-2). */
export type ChangeVisitor = (fromA: number, toA: number, fromB: number, toB: number, inserted: string) => void;

/** Above this many sections, mapPos uses the binary-searched change index. */
const LINEAR_MAP_SECTIONS = 16;

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** @cold */
function pastEnd(pos: number, end: number): never {
  throw new RangeError(`position ${pos} is past the end of the change set (${end})`);
}

export class ChangeSet {
  /** @internal */
  readonly sections: readonly number[];
  /** @internal one entry per section pair ('' for kept sections) */
  readonly inserted: readonly string[];

  /** @internal */
  constructor(sections: readonly number[], inserted: readonly string[]) {
    this.sections = sections;
    this.inserted = inserted;
  }

  /** Length of the document before the change. */
  get length(): number {
    let n = 0;
    const s = this.sections;
    for (let i = 0; i < s.length; i += 2) n += s[i]!;
    return n;
  }

  /** Length of the document after the change. */
  get newLength(): number {
    let n = 0;
    const s = this.sections;
    for (let i = 0; i < s.length; i += 2) {
      const ins = s[i + 1]!;
      n += ins < 0 ? s[i]! : ins;
    }
    return n;
  }

  /** True when the change set changes nothing. */
  get empty(): boolean {
    const s = this.sections;
    for (let i = 1; i < s.length; i += 2) if (s[i]! >= 0) return false;
    return true;
  }

  /** Number of change (non-kept) sections. */
  get changeCount(): number {
    let n = 0;
    const s = this.sections;
    for (let i = 1; i < s.length; i += 2) if (s[i]! >= 0) n++;
    return n;
  }

  /** An empty change set over a document of `length`. */
  static empty(length: number): ChangeSet {
    return length > 0 ? new ChangeSet([length, -1], ['']) : new ChangeSet([], []);
  }

  /**
   * Builds a change set from changes expressed in the coordinates of the original document. Changes
   * may come in any order but must not overlap; several insertions at one position apply in order.
   */
  static of(changes: ChangeSpec | readonly ChangeSpec[], length: number): ChangeSet {
    const list: readonly ChangeSpec[] = Array.isArray(changes) ? changes : [changes as ChangeSpec];
    const sorted = list.length > 1 && !isSorted(list) ? stableSortByFrom(list) : list;
    const w = new SectionWriter();
    let pos = 0;
    for (let i = 0; i < sorted.length; i++) {
      const c = sorted[i]!;
      const from = c.from;
      const to = c.to ?? from;
      if (from < pos || to < from || to > length) {
        throw new RangeError(`invalid or overlapping change ${from}-${to} (document length ${length})`);
      }
      w.keep(from - pos);
      w.del(to - from);
      if (c.insert) w.ins(normalizeEol(c.insert));
      pos = to;
    }
    w.keep(length - pos);
    return w.finish();
  }

  /** Visits every change in order. `visit` must be hoisted in hot code. */
  iterChanges(visit: ChangeVisitor): void {
    const s = this.sections;
    let posA = 0;
    let posB = 0;
    for (let i = 0; i < s.length; i += 2) {
      const len = s[i]!;
      const ins = s[i + 1]!;
      if (ins < 0) {
        posA += len;
        posB += len;
      } else {
        visit(posA, posA + len, posB, posB + ins, this.inserted[i >> 1]!);
        posA += len;
        posB += ins;
      }
    }
  }

  /**
   * @hot Maps a position in the old document to the new one. With assoc < 0 a position at an
   * insertion point stays before the inserted text; with assoc > 0 it moves after it. Positions
   * inside a replaced range map to its start (assoc < 0) or end (assoc > 0).
   */
  mapPos(pos: number, assoc = -1): number {
    const s = this.sections;
    if (s.length > LINEAR_MAP_SECTIONS) return this._mapPosIndexed(pos, assoc);
    let posA = 0;
    let posB = 0;
    for (let i = 0; i < s.length; i += 2) {
      const len = s[i]!;
      const ins = s[i + 1]!;
      const endA = posA + len;
      if (ins < 0) {
        if (endA > pos) return posB + (pos - posA);
        posB += len;
      } else {
        if (endA > pos || (endA === pos && assoc < 0 && len === 0)) {
          return pos === posA || assoc < 0 ? posB : posB + ins;
        }
        posB += ins;
      }
      posA = endA;
    }
    if (pos > posA) return pastEnd(pos, posA);
    return posB + (pos - posA);
  }

  /**
   * @internal Flat change index, built once per change set: [fromA, toA, fromB, toB] per change.
   * Lets mapPos binary-search instead of scanning, so mapping n positions through k changes is
   * O(n log k) rather than O(n k).
   */
  _changeIndex(): Float64Array {
    if (this._index) return this._index;
    const s = this.sections;
    const idx = new Float64Array(this.changeCount * 4);
    let posA = 0;
    let posB = 0;
    let w = 0;
    for (let i = 0; i < s.length; i += 2) {
      const len = s[i]!;
      const ins = s[i + 1]!;
      if (ins >= 0) {
        idx[w++] = posA;
        idx[w++] = posA + len;
        idx[w++] = posB;
        idx[w++] = posB + ins;
        posB += ins;
      } else {
        posB += len;
      }
      posA += len;
    }
    this._index = idx;
    return idx;
  }

  private _index: Float64Array | null = null;
  private _changeSections: Int32Array | null = null;

  /** Inserted text of change c (in change order). */
  private _insertedAt(c: number): string {
    if (!this._changeSections) {
      const cs = new Int32Array(this.changeCount);
      const s = this.sections;
      let w = 0;
      for (let i = 1; i < s.length; i += 2) if (s[i]! >= 0) cs[w++] = i >> 1;
      this._changeSections = cs;
    }
    return this.inserted[this._changeSections[c]!]!;
  }

  /** @hot Same semantics as the linear scan in mapPos. */
  private _mapPosIndexed(pos: number, assoc: number): number {
    const idx = this._changeIndex();
    const k = idx.length >> 2;
    // First change whose toA >= pos.
    let lo = 0;
    let hi = k;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (idx[mid * 4 + 1]! < pos) lo = mid + 1;
      else hi = mid;
    }
    if (lo === k) {
      if (pos > this.length) return pastEnd(pos, this.length);
      return k === 0 ? pos : pos + idx[(k - 1) * 4 + 3]! - idx[(k - 1) * 4 + 1]!;
    }
    const o = lo * 4;
    const fromA = idx[o]!;
    const toA = idx[o + 1]!;
    if (pos < fromA) return pos + idx[o + 2]! - fromA;
    if (toA > pos || (toA === pos && assoc < 0 && toA === fromA)) {
      return pos === fromA || assoc < 0 ? idx[o + 2]! : idx[o + 3]!;
    }
    // pos === toA of a non-empty replacement: just after it (the next change starts later).
    return pos + idx[o + 3]! - toA;
  }

  /** Applies the changes to `doc`, which must have length `this.length`. */
  apply(doc: TextBuffer): TextBuffer {
    if (doc.length !== this.length) {
      throw new RangeError(`change set of length ${this.length} applied to a document of length ${doc.length}`);
    }
    const idx = this._changeIndex();
    const k = idx.length >> 2;
    if (k === 0) return doc;
    if (k === 1) return doc.replace(idx[0]!, idx[1]!, this._insertedAt(0));
    const ranges = new Float64Array(k * 2);
    const texts: string[] = [];
    for (let c = 0; c < k; c++) {
      ranges[c * 2] = idx[c * 4]!;
      ranges[c * 2 + 1] = idx[c * 4 + 1]!;
      texts.push(this._insertedAt(c));
    }
    return doc.replaceRanges(ranges, texts);
  }

  /** The change set that undoes this one. `doc` is the document before the change. */
  invert(doc: TextBuffer): ChangeSet {
    const s = this.sections;
    const w = new SectionWriter();
    let posA = 0;
    for (let i = 0; i < s.length; i += 2) {
      const len = s[i]!;
      const ins = s[i + 1]!;
      if (ins < 0) w.keep(len);
      else {
        w.del(ins);
        w.ins(doc.sliceString(posA, posA + len));
      }
      posA += len;
    }
    return w.finish();
  }

  /** The change set equivalent to applying this one, then `other`. */
  compose(other: ChangeSet): ChangeSet {
    if (this.newLength !== other.length) {
      throw new RangeError(`cannot compose: new length ${this.newLength} != other length ${other.length}`);
    }
    const a = new PartCursor(this);
    const b = new PartCursor(other);
    const w = new SectionWriter();
    for (;;) {
      if (a.kind === DEL) {
        w.del(a.rem);
        a.next();
      } else if (b.kind === INS) {
        w.ins(b.remainingText());
        b.next();
      } else if (a.done || b.done) {
        break;
      } else {
        const n = a.rem < b.rem ? a.rem : b.rem;
        if (a.kind === KEEP) {
          if (b.kind === KEEP) w.keep(n);
          else w.del(n);
        } else if (b.kind === KEEP) {
          w.ins(a.text.slice(a.off, a.off + n));
        }
        a.advance(n);
        b.advance(n);
      }
    }
    return w.finish();
  }

  /** True when any change touches [from, to] in old-document coordinates. */
  touchesRange(from: number, to: number = from): boolean {
    const s = this.sections;
    let posA = 0;
    for (let i = 0; i < s.length && posA <= to; i += 2) {
      const len = s[i]!;
      if (s[i + 1]! >= 0 && posA + len >= from) return true;
      posA += len;
    }
    return false;
  }

  /** Cold: JSON form, `[len, ins-or-text, ...]` (number = kept, [len, text] = replaced). */
  toJSON(): (number | [number, string])[] {
    const out: (number | [number, string])[] = [];
    const s = this.sections;
    for (let i = 0; i < s.length; i += 2) {
      out.push(s[i + 1]! < 0 ? s[i]! : [s[i]!, this.inserted[i >> 1]!]);
    }
    return out;
  }

  static fromJSON(json: readonly (number | readonly [number, string])[]): ChangeSet {
    const w = new SectionWriter();
    for (const part of json) {
      if (typeof part === 'number') w.keep(part);
      else {
        w.del(part[0]);
        w.ins(part[1]);
      }
    }
    return w.finish();
  }
}

/** Builds canonical sections: merges adjacent kept sections and adjacent changes. */
class SectionWriter {
  private readonly sections: number[] = [];
  private readonly inserted: string[] = [];
  private pendDel = 0;
  private pendIns = '';
  private pending = false;

  keep(n: number): void {
    if (n <= 0) return;
    this.flush();
    const s = this.sections;
    const last = s.length - 2;
    if (last >= 0 && s[last + 1] === -1) s[last] = s[last]! + n;
    else {
      s.push(n, -1);
      this.inserted.push('');
    }
  }

  del(n: number): void {
    if (n <= 0) return;
    this.pendDel += n;
    this.pending = true;
  }

  ins(text: string): void {
    if (!text) return;
    this.pendIns += text;
    this.pending = true;
  }

  finish(): ChangeSet {
    this.flush();
    return new ChangeSet(this.sections, this.inserted);
  }

  private flush(): void {
    if (!this.pending) return;
    this.sections.push(this.pendDel, this.pendIns.length);
    this.inserted.push(this.pendIns);
    this.pendDel = 0;
    this.pendIns = '';
    this.pending = false;
  }
}

/** Walks a change set as a stream of KEEP / DEL / INS parts. */
class PartCursor {
  kind = KEEP;
  rem = 0;
  text = '';
  off = 0;
  done = false;
  private i = -2;
  private readonly set: ChangeSet;

  constructor(set: ChangeSet) {
    this.set = set;
    this.nextSection();
  }

  remainingText(): string {
    return this.off === 0 ? this.text : this.text.slice(this.off);
  }

  advance(n: number): void {
    this.rem -= n;
    this.off += n;
    if (this.rem === 0) this.next();
  }

  next(): void {
    if (this.kind === DEL && this.text.length > 0) {
      this.kind = INS;
      this.rem = this.text.length;
      this.off = 0;
      return;
    }
    this.nextSection();
  }

  private nextSection(): void {
    const s = this.set.sections;
    this.i += 2;
    if (this.i >= s.length) {
      this.done = true;
      this.kind = -1;
      this.rem = 0;
      return;
    }
    const len = s[this.i]!;
    const ins = s[this.i + 1]!;
    this.off = 0;
    if (ins < 0) {
      this.kind = KEEP;
      this.rem = len;
      this.text = '';
    } else {
      this.text = this.set.inserted[this.i >> 1]!;
      if (len > 0) {
        this.kind = DEL;
        this.rem = len;
      } else {
        this.kind = INS;
        this.rem = ins;
      }
    }
  }
}

function isSorted(list: readonly ChangeSpec[]): boolean {
  for (let i = 1; i < list.length; i++) if (list[i]!.from < list[i - 1]!.from) return false;
  return true;
}

function stableSortByFrom(list: readonly ChangeSpec[]): ChangeSpec[] {
  // Array.prototype.sort is stable, so insertions at one position keep their order.
  return list.slice().sort((a, b) => a.from - b.from);
}

/**
 * Builds a change set from changes added in ascending, non-overlapping order (multi-cursor edits).
 * Reusable: finish() resets it.
 */
export class ChangeSetBuilder {
  private w = new SectionWriter();
  private pos = 0;

  add(from: number, to: number, insert: string): this {
    if (from < this.pos || to < from) throw new RangeError(`changes must be added in order (${from} < ${this.pos})`);
    this.w.keep(from - this.pos);
    this.w.del(to - from);
    this.w.ins(normalizeEol(insert));
    this.pos = to;
    return this;
  }

  finish(length: number): ChangeSet {
    if (length < this.pos) throw new RangeError(`document length ${length} is before the last change`);
    this.w.keep(length - this.pos);
    const set = this.w.finish();
    this.w = new SectionWriter();
    this.pos = 0;
    return set;
  }
}
