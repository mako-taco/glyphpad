import type { TextBuffer } from '../text/piece-tree.js';
import { CELL_EXTEND, CELL_INVISIBLE, CELL_NARROW, CELL_REGIONAL, CELL_WIDE, cellClass } from './width.js';

// Grid layout of one line (plan §5.2): a streaming scanner over the piece tree's chunks that groups
// code units into grapheme clusters and assigns cells: 1 for most clusters, 2 for wide ones and flag
// pairs, tab stops for tabs, 0 for marks that join the preceding cluster, and one placeholder cell
// for control and invisible characters.
//
// Clusters follow a simplified UAX #29: a base code point plus extenders (marks, ZWJ and the code
// point after it, variation selectors, emoji modifiers, tags), and regional indicator pairs. That
// covers code, CJK, combining marks and emoji sequences; Hangul syllable composition from conjoining
// jamo and Indic conjunct rules are not modelled (each base is its own cluster).
//
// A scan starts at a cluster boundary (a resume point: line-relative offset plus column) and stops
// at the first cluster that starts at or after a column or offset limit, or at the end of the
// scanned range. The stop is always a cluster boundary, so scans can resume where they ended.

/** Cell info bits. The low two bits hold the cell count (1 or 2). */
export const INFO_CELLS = 3;
/** Placeholder for a control or invisible character. */
export const INFO_INVISIBLE = 4;
/** Cluster of several code points; its code units are in `units`. */
export const INFO_MULTI = 8;
/** Emoji presentation: rasterized in color. */
export const INFO_COLOR = 16;

const TAB = 9;

/** Laid-out cells of one row, in column order. Spaces and tabs advance columns but emit no cell. */
export class LineCells {
  count = 0;
  /** Absolute column. */
  col = new Uint32Array(64);
  /** Cluster start, relative to the line start. */
  off = new Int32Array(64);
  /** First code point of the cluster. */
  cp = new Uint32Array(64);
  info = new Uint8Array(64);
  /** For INFO_MULTI cells: start and length of the cluster's code units in `units`. */
  ustart = new Uint32Array(64);
  ulen = new Uint16Array(64);
  units = new Uint16Array(256);
  unitCount = 0;

  /** @cold */
  reset(): void {
    this.count = 0;
    this.unitCount = 0;
  }

  /** @cold */
  _grow(): void {
    const n = this.col.length * 2;
    this.col = growU32(this.col, n);
    this.off = growI32(this.off, n);
    this.cp = growU32(this.cp, n);
    this.ustart = growU32(this.ustart, n);
    const info = new Uint8Array(n);
    info.set(this.info);
    this.info = info;
    const ulen = new Uint16Array(n);
    ulen.set(this.ulen);
    this.ulen = ulen;
  }

  /** @cold */
  _growUnits(min: number): void {
    let n = this.units.length * 2;
    while (n < min) n *= 2;
    const u = new Uint16Array(n);
    u.set(this.units);
    this.units = u;
  }
}

/** @cold */
function growU32(a: Uint32Array, n: number): Uint32Array<ArrayBuffer> {
  const b = new Uint32Array(n);
  b.set(a);
  return b;
}

/** @cold */
function growI32(a: Int32Array, n: number): Int32Array<ArrayBuffer> {
  const b = new Int32Array(n);
  b.set(a);
  return b;
}

/** Where the last scan stopped (module-level out-param, MEM-2). */
export const scanEnd = {
  /** Line-relative offset of the next cluster start (or the line length when `done`). */
  off: 0,
  /** Column at `off`. */
  col: 0,
  /** The scan reached the end of the line. */
  done: false,
  /** Every cluster scanned was printable ASCII (column = offset), with no tabs. */
  simple: true,
  /** Offset of the last emitted-or-skipped cluster start before the stop (for posAtCellColumn). */
  lastOff: 0,
};

// Scanner state, in one object rather than module bindings: optimized code that inlines the
// scanner keeps the fields' small-integer representation (MEM-2).
const S = {
  out: null as LineCells | null,
  tabSize: 4,
  col: 0,
  colStart: 0,
  colStop: 0,
  offStop: 0,
  pos: 0,
  stopped: false,
  simple: true,
  lastOff: 0,
  active: false,
  cStart: 0,
  cLen: 0,
  cCp: 0,
  cCls: 0,
  cCells: 1,
  cInfo: 0,
  cZwj: false,
  cRegional: 0,
  cUnitStart: 0,
  high: 0,
  highPos: 0,
};

/** @hot */
function pushUnits(c: number, n: number): void {
  const o = S.out!;
  if (o.unitCount + 2 > o.units.length) o._growUnits(o.unitCount + 2);
  if (n === 2) {
    const v = c - 0x10000;
    o.units[o.unitCount++] = 0xd800 + (v >> 10);
    o.units[o.unitCount++] = 0xdc00 + (v & 0x3ff);
  } else {
    o.units[o.unitCount++] = c;
  }
}

/** @hot */
function flush(): void {
  S.active = false;
  S.lastOff = S.cStart;
  let cells = S.cCells;
  if (S.cCp === TAB) {
    cells = S.tabSize - (S.col % S.tabSize);
  } else if (S.out !== null && S.cCp !== 32 && S.col + cells > S.colStart) {
    const o = S.out;
    if (o.count === o.col.length) o._grow();
    const i = o.count++;
    o.col[i] = S.col;
    o.off[i] = S.cStart;
    o.cp[i] = S.cCp;
    let info = cells | S.cInfo;
    if ((S.cInfo & INFO_MULTI) !== 0) {
      o.ustart[i] = S.cUnitStart;
      o.ulen[i] = o.unitCount - S.cUnitStart;
    } else {
      o.unitCount = S.cUnitStart;
      info &= ~INFO_MULTI;
    }
    o.info[i] = info;
  } else if (S.out !== null) {
    S.out.unitCount = S.cUnitStart;
  }
  S.col += cells;
}

/** @hot Feeds one code point of `n` code units. Returns false when the scan stops before it. */
function feed(c: number, n: number): boolean {
  const cls = c >= 0x20 && c < 0x7f ? CELL_NARROW : cellClass(c);
  if (S.active) {
    if (cls === CELL_EXTEND || S.cZwj || (cls === CELL_REGIONAL && S.cRegional === 1)) {
      S.cLen += n;
      // ASCII bases aren't copied to `units` until the cluster turns S.out to have several code points.
      if (S.out !== null && (S.cInfo & INFO_MULTI) === 0 && S.cCp < 0x80) pushUnits(S.cCp, 1);
      S.cInfo |= INFO_MULTI;
      if (c === 0xfe0f && S.cCls !== CELL_INVISIBLE) {
        S.cCells = 2;
        S.cInfo |= INFO_COLOR;
      } else if (c === 0xfe0e) {
        S.cInfo &= ~INFO_COLOR;
      } else if (cls === CELL_REGIONAL) {
        S.cCells = 2;
        S.cInfo |= INFO_COLOR;
        S.cRegional = 2;
      } else if (c >= 0x1f3fb && c <= 0x1f3ff) {
        S.cInfo |= INFO_COLOR;
      }
      S.cZwj = c === 0x200d;
      if (S.out !== null) pushUnits(c, n);
      S.pos += n;
      S.simple = false;
      return true;
    }
    flush();
  }
  if (S.pos >= S.offStop || S.col >= S.colStop) {
    S.stopped = true;
    return false;
  }
  S.active = true;
  S.cStart = S.pos;
  S.cLen = n;
  S.cCp = c;
  S.cCls = cls;
  S.cZwj = false;
  S.cRegional = cls === CELL_REGIONAL ? 1 : 0;
  S.cInfo = 0;
  S.cCells = 1;
  if (cls === CELL_WIDE) {
    S.cCells = 2;
    if (c >= 0x1f000 || (c >= 0x2300 && c < 0x2c00)) S.cInfo = INFO_COLOR;
  } else if (cls === CELL_INVISIBLE && c !== TAB) {
    S.cInfo = INFO_INVISIBLE;
  }
  if (c >= 0x80 || c < 0x20 || c === 0x7f) S.simple = false;
  if (S.out !== null) {
    S.cUnitStart = S.out.unitCount;
    if (c >= 0x80) pushUnits(c, n);
  }
  S.pos += n;
  return true;
}

const visitor = (text: string, start: number, end: number): void => {
  for (let i = start; i < end; i++) {
    if (S.stopped) return;
    const u = text.charCodeAt(i);
    if (S.high !== 0) {
      if (u >= 0xdc00 && u < 0xe000) {
        const h = S.high;
        S.high = 0;
        feed(0x10000 + ((h - 0xd800) << 10) + (u - 0xdc00), 2);
        continue;
      }
      const h = S.high;
      S.high = 0;
      if (!feed(h, 1)) return;
    }
    if (u >= 0xd800 && u < 0xdc00) {
      S.high = u;
      S.highPos = S.pos;
      continue;
    }
    feed(u, 1);
  }
};

/**
 * @hot Scans line [lineFrom, lineTo) from the resume point (`startOff` relative to the line start,
 * at column `startCol`), through at most `scanTo` (absolute offset). Cells whose columns reach into
 * [winStart, …) are written to `cells` when given; the scan stops at the first cluster starting at
 * or after column `winEnd` or relative offset `stopOff`. Results are in `scanEnd`.
 */
export function scanLine(
  doc: TextBuffer,
  lineFrom: number,
  lineTo: number,
  tab: number,
  startOff: number,
  startCol: number,
  winStart: number,
  winEnd: number,
  stopOff: number,
  scanTo: number,
  cells: LineCells | null,
): void {
  S.out = cells;
  S.tabSize = tab;
  S.col = startCol;
  S.colStart = winStart;
  S.colStop = winEnd;
  S.offStop = stopOff;
  S.pos = startOff;
  S.stopped = false;
  S.simple = true;
  S.lastOff = startOff;
  S.active = false;
  S.high = 0;
  const to = scanTo < lineTo ? scanTo : lineTo;
  doc.forEachChunk(lineFrom + startOff, to, visitor);
  const atEnd = !S.stopped && to >= lineTo;
  if (atEnd) {
    if (S.high !== 0) {
      const h = S.high;
      S.high = 0;
      feed(h, 1);
    }
    if (S.active && !S.stopped) flush();
  }
  scanEnd.simple = S.simple;
  scanEnd.lastOff = S.lastOff;
  if (S.stopped || atEnd) {
    scanEnd.off = S.stopped ? S.pos : lineTo - lineFrom;
    scanEnd.col = S.col;
    scanEnd.done = !S.stopped;
  } else {
    // The range ended inside the line: resume at the pending cluster, which may continue.
    scanEnd.off = S.active ? S.cStart : S.high !== 0 ? S.highPos : S.pos;
    scanEnd.col = S.col;
    scanEnd.done = false;
    if (S.active && S.out !== null) S.out.unitCount = S.cUnitStart;
  }
  S.out = null;
}

/**
 * "No limit" for columns and offsets: the largest small integer (31-bit Smi). Larger int32 constants
 * are boxed into heap numbers when passed to a call that isn't inlined (MEM-2).
 */
export const NO_LIMIT = 0x3fffffff;
const INF = NO_LIMIT;

/** @hot Cell column of `pos` on the line starting at `lineStart` (tabs expanded, wide = 2 cells). */
export function cellColumnAt(doc: TextBuffer, lineStart: number, at: number, tab: number): number {
  const lineEnd = doc.lineEnd(doc.lineNumberAt(lineStart));
  scanLine(doc, lineStart, lineEnd, tab, 0, 0, INF, INF, at - lineStart, lineEnd, null);
  return scanEnd.col;
}

/**
 * @hot Position on `line` whose column is closest to `target` without passing it: inside a wide
 * cluster, its start. Clamped to the line end.
 */
export function posAtCellColumn(doc: TextBuffer, line: number, target: number, tab: number): number {
  const from = doc.lineStart(line);
  const to = doc.lineEnd(line);
  if (target <= 0) return from;
  scanLine(doc, from, to, tab, 0, 0, INF, target, INF, to, null);
  if (scanEnd.done) return to;
  return from + (scanEnd.col === target ? scanEnd.off : scanEnd.lastOff);
}

/** @hot Total columns of line [from, to). */
export function lineColumns(doc: TextBuffer, from: number, to: number, tab: number): number {
  scanLine(doc, from, to, tab, 0, 0, INF, INF, INF, to, null);
  return scanEnd.col;
}
