import type { SelectionAccessor } from '../state/selection.js';
import type { TextBuffer } from '../text/piece-tree.js';

// Text helpers shared by the headless commands.
//
// Columns are cells with tab stops expanded; every other code point is one cell. East Asian wide
// characters (two cells) need the layout width table, which arrives with M2's layout; until then
// a wide character counts as one cell for goal columns.

// Column walks read the piece tree chunk by chunk (forEachChunk), not per charCodeAt, which costs
// a tree descent per character. Visitors are hoisted with module state (MEM-2).
let walkCol = 0;
let walkTab = 4;
let walkTarget = 0;
let walkFound = -1;
let walkPrevHigh = false;

function advance(c: number): number {
  if (c === 9) return walkCol + walkTab - (walkCol % walkTab);
  if (c >= 0xdc00 && c < 0xe000 && walkPrevHigh) return walkCol;
  return isZeroWidth(c) ? walkCol : walkCol + 1;
}

const columnVisitor = (text: string, start: number, end: number): void => {
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    walkCol = advance(c);
    walkPrevHigh = c >= 0xd800 && c < 0xdc00;
  }
};

let walkPos = 0;
const positionVisitor = (text: string, start: number, end: number): void => {
  for (let i = start; i < end && walkFound < 0; i++) {
    const c = text.charCodeAt(i);
    const next = advance(c);
    if (next > walkTarget) walkFound = walkPos;
    walkCol = next;
    walkPrevHigh = c >= 0xd800 && c < 0xdc00;
    walkPos++;
  }
};

/** Cell column of `pos` on the line starting at `lineStart`. */
export function columnAt(doc: TextBuffer, lineStart: number, pos: number, tabSize: number): number {
  walkCol = 0;
  walkTab = tabSize;
  walkPrevHigh = false;
  doc.forEachChunk(lineStart, pos, columnVisitor);
  return walkCol;
}

const COLUMN_WINDOW_SLACK = 64;

/** Position on `line` closest to cell column `col` without passing it (clamped to the line end). */
export function posAtColumn(doc: TextBuffer, line: number, col: number, tabSize: number): number {
  const start = doc.lineStart(line);
  const end = doc.lineEnd(line);
  walkCol = 0;
  walkTab = tabSize;
  walkTarget = col;
  walkFound = -1;
  walkPrevHigh = false;
  walkPos = start;
  // Every non-zero-width character advances at least one cell, so the answer is usually within
  // col + slack code units; walk windows instead of the whole (possibly minified) line.
  for (let from = start; from < end; ) {
    const to = Math.min(end, from + col + COLUMN_WINDOW_SLACK);
    doc.forEachChunk(from, to, positionVisitor);
    if (walkFound >= 0) break;
    from = to;
  }
  return walkFound >= 0 ? walkFound : end;
}

function isZeroWidth(c: number): boolean {
  return (c >= 0x300 && c < 0x370) || c === 0x200d || (c >= 0xfe00 && c < 0xfe10);
}

let segmenter: Intl.Segmenter | null = null;
const CLUSTER_WINDOW = 64;

function getSegmenter(): Intl.Segmenter {
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' }));
}

/** End of the grapheme cluster starting at `pos`; a line break is one cluster. */
export function nextCluster(doc: TextBuffer, pos: number): number {
  const len = doc.length;
  if (pos >= len) return len;
  const c = doc.charCodeAt(pos);
  if (c === 10) return pos + 1;
  const n = pos + 1 < len ? doc.charCodeAt(pos + 1) : 10;
  if (c < 0xd800 && n < 0x300) return pos + 1;
  const end = doc.lineEnd(doc.lineNumberAt(pos));
  const text = doc.sliceString(pos, Math.min(end, pos + CLUSTER_WINDOW));
  for (const seg of getSegmenter().segment(text)) return pos + seg.segment.length;
  return pos + 1;
}

/** Start of the grapheme cluster ending at `pos`. */
export function prevCluster(doc: TextBuffer, pos: number): number {
  if (pos <= 0) return 0;
  const c = doc.charCodeAt(pos - 1);
  if (c === 10) return pos - 1;
  if (c < 0x300) return pos - 1;
  const start = doc.lineStart(doc.lineNumberAt(pos));
  const from = Math.max(start, pos - CLUSTER_WINDOW);
  const text = doc.sliceString(from, pos);
  let last = 0;
  for (const seg of getSegmenter().segment(text)) last = seg.index;
  return from + last;
}

export const CLASS_SPACE = 0;
export const CLASS_WORD = 1;
export const CLASS_PUNCT = 2;
export const CLASS_NEWLINE = 3;

const wordRe = /[\p{L}\p{N}\p{M}]/u;
const spaceRe = /\s/u;

/** Character class for word motion. `wordChars` adds word characters. */
export function charClass(code: number, wordChars: string): number {
  if (code === 10) return CLASS_NEWLINE;
  if (code === 32 || code === 9) return CLASS_SPACE;
  if (code < 0x80) {
    if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95) return CLASS_WORD;
    if (wordChars.length > 0 && wordChars.includes(String.fromCharCode(code))) return CLASS_WORD;
    return code < 32 ? CLASS_SPACE : CLASS_PUNCT;
  }
  if (code >= 0xd800 && code < 0xe000) return CLASS_WORD;
  const ch = String.fromCharCode(code);
  if (wordRe.test(ch) || wordChars.includes(ch)) return CLASS_WORD;
  return spaceRe.test(ch) ? CLASS_SPACE : CLASS_PUNCT;
}

/** VS Code cursorWordRight: skip spaces, then one run of word or punctuation characters. */
export function wordRight(doc: TextBuffer, pos: number, wordChars: string): number {
  const len = doc.length;
  let p = pos;
  while (p < len && charClass(doc.charCodeAt(p), wordChars) === CLASS_SPACE) p++;
  if (p >= len) return len;
  const cls = charClass(doc.charCodeAt(p), wordChars);
  if (cls === CLASS_NEWLINE) return p === pos ? p + 1 : p;
  while (p < len && charClass(doc.charCodeAt(p), wordChars) === cls) p++;
  return p;
}

/** VS Code cursorWordLeft: skip spaces backwards, then one run of word or punctuation characters. */
export function wordLeft(doc: TextBuffer, pos: number, wordChars: string): number {
  let p = pos;
  while (p > 0 && charClass(doc.charCodeAt(p - 1), wordChars) === CLASS_SPACE) p--;
  if (p <= 0) return 0;
  const cls = charClass(doc.charCodeAt(p - 1), wordChars);
  if (cls === CLASS_NEWLINE) return p === pos ? p - 1 : p;
  while (p > 0 && charClass(doc.charCodeAt(p - 1), wordChars) === cls) p--;
  return p;
}

/** The word around `pos` as [from, to], or null when `pos` doesn't touch a word. */
export function wordAt(doc: TextBuffer, pos: number, wordChars: string, out: Int32Array): boolean {
  const len = doc.length;
  const after = pos < len && charClass(doc.charCodeAt(pos), wordChars) === CLASS_WORD;
  const before = pos > 0 && charClass(doc.charCodeAt(pos - 1), wordChars) === CLASS_WORD;
  if (!after && !before) return false;
  let from = pos;
  let to = pos;
  while (from > 0 && charClass(doc.charCodeAt(from - 1), wordChars) === CLASS_WORD) from--;
  while (to < len && charClass(doc.charCodeAt(to), wordChars) === CLASS_WORD) to++;
  out[0] = from;
  out[1] = to;
  return true;
}

/** Length of the leading whitespace of `line`. */
export function indentLength(doc: TextBuffer, line: number): number {
  const start = doc.lineStart(line);
  const end = doc.lineEnd(line);
  let p = start;
  while (p < end) {
    const c = doc.charCodeAt(p);
    if (c !== 32 && c !== 9) break;
    p++;
  }
  return p - start;
}

/**
 * Lines covered by the selection, as flat [fromLine, toLine, firstRange, lastRange] blocks in
 * order. A range ending at a line start doesn't cover that line. Blocks that share a line merge;
 * with `mergeAdjacent`, blocks on consecutive lines merge too (line moves).
 */
export function lineBlocks(doc: TextBuffer, sel: SelectionAccessor, mergeAdjacent: boolean): number[] {
  const out: number[] = [];
  for (let i = 0; i < sel.count; i++) {
    const from = sel.from(i);
    const to = sel.to(i);
    const fromLine = doc.lineNumberAt(from);
    let toLine = doc.lineNumberAt(to);
    if (to > from && toLine > fromLine && doc.lineStart(toLine) === to) toLine--;
    const n = out.length;
    if (n > 0 && (fromLine <= out[n - 3]! || (mergeAdjacent && fromLine === out[n - 3]! + 1))) {
      if (toLine > out[n - 3]!) out[n - 3] = toLine;
      out[n - 1] = i;
    } else {
      out.push(fromLine, toLine, i, i);
    }
  }
  return out;
}
