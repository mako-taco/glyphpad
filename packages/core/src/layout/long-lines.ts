import type { ChangeSet } from '../state/change-set.js';
import type { TextBuffer } from '../text/piece-tree.js';
import { NO_LIMIT, scanEnd, scanLine } from './grid.js';

// Column index for very long lines (plan §5.3, horizontal virtualization). A line longer than
// LONG_LINE code units is never laid out whole: rows lay out a column window, which needs the
// offset of a column deep inside the line. The index records (offset, column) checkpoints at
// cluster boundaries about every CHECKPOINT code units, built lazily as far as a lookup needs and
// extended by the idle scheduler, so a lookup scans at most one checkpoint interval.

export const LONG_LINE = 4096;
const CHECKPOINT = 4096;
const INF = NO_LIMIT;

export class LongLineIndex {
  doc: TextBuffer | null = null;
  from = 0;
  to = 0;
  tab = 4;
  count = 0;
  ckOff = new Int32Array(64);
  ckCol = new Int32Array(64);
  /** All scanned clusters were printable ASCII without tabs (column = offset). */
  simple = true;
  done = false;
  lastUsed = 0;

  get scannedCol(): number {
    return this.ckCol[this.count - 1]!;
  }

  get scannedOff(): number {
    return this.ckOff[this.count - 1]!;
  }

  /** Total columns, or an estimate (scanned columns plus remaining code units) until done. */
  get columns(): number {
    return this.done ? this.scannedCol : this.scannedCol + (this.to - this.from - this.scannedOff);
  }

  /** @cold */
  reset(doc: TextBuffer, from: number, to: number, tab: number): void {
    this.doc = doc;
    this.from = from;
    this.to = to;
    this.tab = tab;
    this.count = 1;
    this.ckOff[0] = 0;
    this.ckCol[0] = 0;
    this.simple = true;
    this.done = from === to;
  }

  /** @hot Scans one more checkpoint interval. Returns false when the line is complete. */
  step(): boolean {
    if (this.done) return false;
    const off = this.scannedOff;
    scanLine(this.doc!, this.from, this.to, this.tab, off, this.scannedCol, INF, INF, INF, this.from + off + CHECKPOINT, null);
    if (!scanEnd.simple) this.simple = false;
    if (scanEnd.off === off && !scanEnd.done) {
      // One cluster longer than the interval (a pathological run of combining marks): take it whole.
      scanLine(this.doc!, this.from, this.to, this.tab, off, this.scannedCol, INF, INF, INF, this.to, null);
    }
    if (this.count === this.ckOff.length) this._grow();
    this.ckOff[this.count] = scanEnd.off;
    this.ckCol[this.count] = scanEnd.col;
    this.count++;
    this.done = scanEnd.done;
    return !this.done;
  }

  /**
   * @hot Resume point at or before column `col`, extending the index as needed. Writes the
   * line-relative offset and column to `resume`.
   */
  resumeFor(col: number): void {
    while (!this.done && this.scannedCol <= col) this.step();
    let lo = 0;
    let hi = this.count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.ckCol[mid]! <= col) lo = mid;
      else hi = mid - 1;
    }
    resume.off = this.ckOff[lo]!;
    resume.col = this.ckCol[lo]!;
  }

  /** @cold */
  _grow(): void {
    const n = this.ckOff.length * 2;
    const o = new Int32Array(n);
    o.set(this.ckOff);
    this.ckOff = o;
    const c = new Int32Array(n);
    c.set(this.ckCol);
    this.ckCol = c;
  }
}

/** Out-param of `LongLineIndex.resumeFor` (MEM-2). */
export const resume = { off: 0, col: 0 };

/** A small LRU of long-line indexes, mapped through document changes. */
export class LongLineCache {
  readonly entries: LongLineIndex[] = [];
  private _clock = 0;

  constructor(readonly capacity = 8) {
    for (let i = 0; i < capacity; i++) this.entries.push(new LongLineIndex());
  }

  /** @hot The index for line [from, to) of `doc`, reusing the least recently used entry if new. */
  get(doc: TextBuffer, from: number, to: number, tab: number): LongLineIndex {
    let victim = this.entries[0]!;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.doc === doc && e.from === from && e.to === to && e.tab === tab) {
        e.lastUsed = ++this._clock;
        return e;
      }
      if (e.lastUsed < victim.lastUsed) victim = e;
    }
    victim.reset(doc, from, to, tab);
    victim.lastUsed = ++this._clock;
    return victim;
  }

  /** @hot Maps entries to the new document; entries whose line was edited are dropped. */
  mapChanges(changes: ChangeSet, doc: TextBuffer): void {
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.doc === null) continue;
      if (changes.touchesRange(e.from, e.to)) {
        e.doc = null;
        e.lastUsed = 0;
        continue;
      }
      e.from = changes.mapPos(e.from, 1);
      e.to = changes.mapPos(e.to, -1);
      e.doc = doc;
    }
  }
}
