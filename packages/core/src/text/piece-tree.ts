import { GrowableArray } from '../mem/growable.js';
import { detectEol, normalizeEol, type LineEnding } from './eol.js';

// Piece tree (plan §4.1, D1): a piece table indexed by a persistent AVL tree.
//
// Text lives in a ChunkStore of strings up to CHUNK_SIZE code units: read-only chunks cut from the
// original text, and append-only "add" chunks for inserted text. Each chunk keeps the positions of
// its '\n' characters, so a piece can find its k-th line break with one array read. The store is
// shared by every version derived from one document; it only ever grows, so older versions stay
// valid. Tree nodes are immutable; edits path-copy O(log n) nodes (split + join).
//
// Positions are UTF-16 code-unit offsets. Lines are 0-based. Line endings are normalized to '\n';
// the original style is kept in `eol` for serialization.

export const CHUNK_SIZE = 64 * 1024;
const LF = 10;

class ChunkStore {
  readonly chunks: string[] = [];
  readonly newlines: GrowableArray<Uint32Array>[] = [];
  /** Index of the chunk currently receiving inserts, or -1. */
  addChunk = -1;

  pushChunk(text: string): number {
    const nl = new GrowableArray(Uint32Array, 16);
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) nl.push(i);
    this.chunks.push(text);
    this.newlines.push(nl);
    return this.chunks.length - 1;
  }

  /** Appends to the add chunk if `text` fits; returns the start offset in that chunk, or -1. */
  tryAppend(text: string): number {
    const c = this.addChunk;
    if (c < 0) return -1;
    const cur = this.chunks[c]!;
    if (cur.length + text.length > CHUNK_SIZE) return -1;
    const start = cur.length;
    this.chunks[c] = cur + text;
    const nl = this.newlines[c]!;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) nl.push(start + i);
    return start;
  }
}

class PieceNode {
  readonly height: number;
  /** Total length of this subtree. */
  readonly size: number;
  /** Total line feeds in this subtree. */
  readonly lfs: number;
  /** Pieces in this subtree. */
  readonly count: number;

  constructor(
    readonly chunk: number,
    readonly start: number,
    readonly length: number,
    /** Index into the chunk's newline array of the first '\n' at or after `start`. */
    readonly nlStart: number,
    /** Line feeds inside this piece. */
    readonly lf: number,
    readonly left: PieceNode | null,
    readonly right: PieceNode | null,
  ) {
    const hl = left ? left.height : 0;
    const hr = right ? right.height : 0;
    this.height = (hl > hr ? hl : hr) + 1;
    this.size = (left ? left.size : 0) + length + (right ? right.size : 0);
    this.lfs = (left ? left.lfs : 0) + lf + (right ? right.lfs : 0);
    this.count = (left ? left.count : 0) + 1 + (right ? right.count : 0);
  }
}

type Tree = PieceNode | null;

const height = (n: Tree) => (n ? n.height : 0);
const sizeOf = (n: Tree) => (n ? n.size : 0);
const lfsOf = (n: Tree) => (n ? n.lfs : 0);

/** A node carrying `p`'s piece with new children. */
function mk(p: PieceNode, l: Tree, r: Tree): PieceNode {
  return new PieceNode(p.chunk, p.start, p.length, p.nlStart, p.lf, l, r);
}

function leaf(chunk: number, start: number, length: number, nlStart: number, lf: number): PieceNode {
  return new PieceNode(chunk, start, length, nlStart, lf, null, null);
}

/** Builds `p` over l and r when their heights differ by at most 2, rotating as needed. */
function balance(p: PieceNode, l: Tree, r: Tree): PieceNode {
  const hl = height(l);
  const hr = height(r);
  if (hl > hr + 1) {
    const L = l!;
    if (height(L.left) >= height(L.right)) return mk(L, L.left, mk(p, L.right, r));
    const LR = L.right!;
    return mk(LR, mk(L, L.left, LR.left), mk(p, LR.right, r));
  }
  if (hr > hl + 1) {
    const R = r!;
    if (height(R.right) >= height(R.left)) return mk(R, mk(p, l, R.left), R.right);
    const RL = R.left!;
    return mk(RL, mk(p, l, RL.left), mk(R, RL.right, R.right));
  }
  return mk(p, l, r);
}

/** AVL join: all of l, then p's piece, then all of r. O(|height(l) - height(r)|). */
function join(l: Tree, p: PieceNode, r: Tree): PieceNode {
  const hl = height(l);
  const hr = height(r);
  if (hl > hr + 1) return balance(l!, l!.left, join(l!.right, p, r));
  if (hr > hl + 1) return balance(r!, join(l, p, r!.left), r!.right);
  return mk(p, l, r);
}

let popped: PieceNode | null = null;

/** Removes the last piece of `n` into `popped`; returns the rest. */
function popLast(n: PieceNode): Tree {
  if (!n.right) {
    popped = n;
    return n.left;
  }
  const rest = popLast(n.right);
  return balance(n, n.left, rest);
}

function concat(l: Tree, r: Tree): Tree {
  if (!l) return r;
  if (!r) return l;
  const rest = popLast(l);
  return join(rest, popped!, r);
}

/** First index in [lo, hi) of `arr` whose value is >= x. */
function lowerBound(arr: Uint32Array, x: number, lo: number, hi: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

let splitL: Tree = null;
let splitR: Tree = null;

/** Splits `n` at offset `k` into splitL (first k code units) and splitR. */
function split(store: ChunkStore, n: Tree, k: number): void {
  if (!n) {
    splitL = splitR = null;
    return;
  }
  const ll = sizeOf(n.left);
  if (k <= ll) {
    split(store, n.left, k);
    splitR = join(splitR, n, n.right);
    return;
  }
  k -= ll;
  if (k >= n.length) {
    split(store, n.right, k - n.length);
    splitL = join(n.left, n, splitL);
    return;
  }
  const nl = store.newlines[n.chunk]!.data;
  const lfA = lowerBound(nl, n.start + k, n.nlStart, n.nlStart + n.lf) - n.nlStart;
  const a = leaf(n.chunk, n.start, k, n.nlStart, lfA);
  const b = leaf(n.chunk, n.start + k, n.length - k, n.nlStart + lfA, n.lf - lfA);
  splitL = join(n.left, a, null);
  splitR = join(null, b, n.right);
}

function buildBalanced(pieces: PieceNode[], lo: number, hi: number): Tree {
  if (lo >= hi) return null;
  const mid = (lo + hi) >>> 1;
  return mk(pieces[mid]!, buildBalanced(pieces, lo, mid), buildBalanced(pieces, mid + 1, hi));
}

/** Cold-path line object (MEM-7). */
export interface Line {
  /** 0-based line number. */
  readonly number: number;
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/** Callback for forEachChunk: read `text.charCodeAt(i)` for i in [start, end). Hoist it (MEM-2). */
export type ChunkVisitor = (text: string, start: number, end: number) => void;

/** @cold */
function offsetOutOfRange(offset: number): never {
  throw new RangeError(`offset ${offset} out of range`);
}

/** @cold */
function lineOutOfRange(n: number): never {
  throw new RangeError(`line ${n} out of range`);
}

export class TextBuffer {
  /** Line ending style of the original text, used by `serialize()`. */
  readonly eol: LineEnding;
  private readonly _store: ChunkStore;
  private readonly _root: Tree;

  private constructor(store: ChunkStore, root: Tree, eol: LineEnding) {
    this._store = store;
    this._root = root;
    this.eol = eol;
  }

  /** Cold: creates a buffer from text. Line endings are normalized to '\n'. */
  static of(text: string, eol?: LineEnding): TextBuffer {
    const detected = eol ?? detectEol(text);
    const norm = normalizeEol(text);
    const store = new ChunkStore();
    const pieces: PieceNode[] = [];
    for (let at = 0; at < norm.length; at += CHUNK_SIZE) {
      const chunkText = norm.slice(at, at + CHUNK_SIZE);
      const c = store.pushChunk(chunkText);
      pieces.push(leaf(c, 0, chunkText.length, 0, store.newlines[c]!.length));
    }
    return new TextBuffer(store, buildBalanced(pieces, 0, pieces.length), detected);
  }

  static empty(): TextBuffer {
    return TextBuffer.of('');
  }

  get length(): number {
    return sizeOf(this._root);
  }

  get lineCount(): number {
    return lfsOf(this._root) + 1;
  }

  /** Number of pieces (tree nodes). */
  get pieceCount(): number {
    return this._root ? this._root.count : 0;
  }

  /** @hot 0-based line containing `offset` (O(log n)). */
  lineNumberAt(offset: number): number {
    if (offset < 0 || offset > this.length) return offsetOutOfRange(offset);
    let node = this._root;
    let acc = 0;
    while (node) {
      const ll = sizeOf(node.left);
      if (offset < ll) {
        node = node.left;
        continue;
      }
      acc += lfsOf(node.left);
      offset -= ll;
      if (offset <= node.length) {
        const nl = this._store.newlines[node.chunk]!.data;
        return acc + lowerBound(nl, node.start + offset, node.nlStart, node.nlStart + node.lf) - node.nlStart;
      }
      acc += node.lf;
      offset -= node.length;
      node = node.right;
    }
    return acc;
  }

  /** @hot Offset of the first character of line `n` (O(log n)). */
  lineStart(n: number): number {
    if (n <= 0) {
      if (n === 0) return 0;
      lineOutOfRange(n);
    }
    let k = n - 1;
    let node = this._root;
    let acc = 0;
    while (node) {
      const llf = lfsOf(node.left);
      if (k < llf) {
        node = node.left;
        continue;
      }
      k -= llf;
      acc += sizeOf(node.left);
      if (k < node.lf) {
        const nl = this._store.newlines[node.chunk]!.data;
        return acc + nl[node.nlStart + k]! - node.start + 1;
      }
      k -= node.lf;
      acc += node.length;
      node = node.right;
    }
    return lineOutOfRange(n);
  }

  /** @hot Offset just past the last character of line `n`, before its '\n'. */
  lineEnd(n: number): number {
    return n === this.lineCount - 1 ? this.length : this.lineStart(n + 1) - 1;
  }

  /** @hot */
  lineLength(n: number): number {
    return this.lineEnd(n) - this.lineStart(n);
  }

  /** @hot UTF-16 code unit at `offset` (O(log n)). NaN when out of range. */
  charCodeAt(offset: number): number {
    let node = this._root;
    while (node) {
      const ll = sizeOf(node.left);
      if (offset < ll) {
        node = node.left;
        continue;
      }
      offset -= ll;
      if (offset < node.length) return this._store.chunks[node.chunk]!.charCodeAt(node.start + offset);
      offset -= node.length;
      node = node.right;
    }
    return NaN;
  }

  /**
   * @hot Visits the text in [from, to) as (chunk string, start, end) triples in document order, so
   * callers can read code units without building strings. `visit` must be hoisted (MEM-2).
   */
  forEachChunk(from: number, to: number, visit: ChunkVisitor): void {
    if (from < to) visitRange(this._store, this._root, 0, from, to, visit);
  }

  /** Text in [from, to). Allocates the result string. */
  sliceString(from: number, to: number = this.length): string {
    if (from < 0 || to > this.length || from > to) throw new RangeError(`range ${from}-${to} out of range`);
    if (from === to) return '';
    const parts: string[] = [];
    collect(this._store, this._root, 0, from, to, parts);
    return parts.length === 1 ? parts[0]! : parts.join('');
  }

  /** Cold: the line containing `offset`. */
  lineAt(offset: number): Line {
    return this.line(this.lineNumberAt(offset));
  }

  /** Cold: line `n` (0-based). */
  line(n: number): Line {
    const from = this.lineStart(n);
    const to = this.lineEnd(n);
    return { number: n, from, to, text: this.sliceString(from, to) };
  }

  /** Cold: iterates [from, to) in chunk-sized strings, without building one huge string. */
  *iterRange(from = 0, to: number = this.length): Iterable<string> {
    const parts: string[] = [];
    collect(this._store, this._root, 0, from, to, parts);
    yield* parts;
  }

  /** Returns a new version with [from, to) replaced by `text`. The receiver is unchanged. */
  replace(from: number, to: number, text: string): TextBuffer {
    const len = this.length;
    if (from < 0 || to > len || from > to) throw new RangeError(`range ${from}-${to} out of range`);
    const insert = normalizeEol(text);
    if (from === to && insert.length === 0) return this;
    const store = this._store;

    // Typing fast path: inserting where the add chunk's tail piece ends grows that one leaf with a
    // single root-to-leaf path copy (tree shape unchanged, no split or join).
    if (from === to && from > 0) {
      const last = pieceEndingAt(this._root, from);
      const c = store.addChunk;
      if (last && last.chunk === c && last.start + last.length === store.chunks[c]!.length) {
        const start = store.tryAppend(insert);
        if (start >= 0) {
          const added = store.newlines[c]!.length - (last.nlStart + last.lf);
          return new TextBuffer(store, growEndingAt(this._root!, from, insert.length, added), this.eol);
        }
      }
    }

    // Backspace / forward-delete fast path: a deletion inside one piece that touches its end or
    // start shrinks that piece with one path copy.
    if (insert.length === 0) {
      const p = pieceSpanning(this._root, from, to);
      if (p) {
        const a = from - spanStart;
        const b = to - spanStart;
        const nl = store.newlines[p.chunk]!.data;
        const nlEnd = p.nlStart + p.lf;
        if (b === p.length && a > 0) {
          const lf = lowerBound(nl, p.start + a, p.nlStart, nlEnd) - p.nlStart;
          return new TextBuffer(store, reshapeAt(this._root!, from, p.start, a, p.nlStart, lf), this.eol);
        }
        if (a === 0 && b < p.length) {
          const nlStart = lowerBound(nl, p.start + b, p.nlStart, nlEnd);
          return new TextBuffer(store, reshapeAt(this._root!, from, p.start + b, p.length - b, nlStart, nlEnd - nlStart), this.eol);
        }
      }
    }

    split(store, this._root, to);
    let left = splitL;
    const right = splitR;
    if (from < to) {
      split(store, left, from);
      left = splitL;
    }

    if (insert.length === 0) return new TextBuffer(store, concat(left, right), this.eol);

    // Typing fast path: extend the piece that ends exactly at the add chunk's tail.
    if (left) {
      const rest = popLast(left);
      const last = popped!;
      const c = store.addChunk;
      if (last.chunk === c && last.start + last.length === store.chunks[c]!.length) {
        const start = store.tryAppend(insert);
        if (start >= 0) {
          const added = store.newlines[c]!.length - (last.nlStart + last.lf);
          const grown = leaf(c, last.start, last.length + insert.length, last.nlStart, last.lf + added);
          return new TextBuffer(store, join(rest, grown, right), this.eol);
        }
      }
    }

    let mid: Tree = null;
    for (let at = 0; at < insert.length; ) {
      const piece = appendPiece(store, insert, at);
      at += piece.length;
      mid = join(mid, piece, null);
    }
    return new TextBuffer(store, concat(concat(left, mid), right), this.eol);
  }

  /**
   * Replaces many ranges at once. `ranges` holds [from, to] pairs in ascending, non-overlapping
   * order (old-document coordinates); `texts[i]` replaces range i. Equivalent to applying the
   * replacements back to front, but rebuilds the tree in one O(pieces + changes) pass when that is
   * cheaper than one O(log n) path copy per change (large multi-cursor edits).
   */
  replaceRanges(ranges: ArrayLike<number>, texts: readonly string[]): TextBuffer {
    const k = texts.length;
    const pieces = this.pieceCount;
    // Per-change cost is ~3 path copies of `height` nodes; the bulk pass touches every piece once.
    if (k < 32 || k * 3 * height(this._root) < pieces) {
      if (k === 0) return this;
      let doc = this.replace(ranges[k * 2 - 2]!, ranges[k * 2 - 1]!, texts[k - 1]!);
      for (let i = k - 2; i >= 0; i--) doc = doc.replace(ranges[i * 2]!, ranges[i * 2 + 1]!, texts[i]!);
      return doc;
    }
    const store = this._store;
    const src: PieceNode[] = [];
    flatten(this._root, src);
    const out: PieceNode[] = [];
    let pi = 0;
    let pStart = 0;
    let pos = 0;
    // Copies document text [pos, end) from the source pieces into `out`.
    const copyTo = (end: number) => {
      while (pos < end) {
        const p = src[pi]!;
        const pEnd = pStart + p.length;
        const a = pos - pStart;
        const b = (end < pEnd ? end : pEnd) - pStart;
        out.push(a === 0 && b === p.length ? p : slicePiece(store, p, a, b));
        pos = pStart + b;
        if (pos === pEnd) {
          pi++;
          pStart = pEnd;
        }
      }
    };
    const skipTo = (end: number) => {
      while (pi < src.length && pStart + src[pi]!.length <= end) {
        pStart += src[pi]!.length;
        pi++;
      }
      pos = end;
    };
    for (let i = 0; i < k; i++) {
      const from = ranges[i * 2]!;
      const to = ranges[i * 2 + 1]!;
      if (from < pos || to < from || to > this.length) throw new RangeError(`range ${from}-${to} out of order or range`);
      copyTo(from);
      skipTo(to);
      const insert = normalizeEol(texts[i]!);
      for (let at = 0; at < insert.length; ) {
        const piece = appendPiece(store, insert, at);
        at += piece.length;
        out.push(piece);
      }
    }
    copyTo(this.length);
    return new TextBuffer(store, buildBalanced(out, 0, out.length), this.eol);
  }

  /** The whole text with '\n' line endings. */
  toString(): string {
    return this.sliceString(0, this.length);
  }

  /** The whole text with the original line ending style. */
  serialize(eol: LineEnding = this.eol): string {
    const s = this.toString();
    return eol === '\n' ? s : s.split('\n').join(eol);
  }

  /** Test helper: verifies AVL balance and every cached aggregate. Throws on violation. */
  checkInvariants(): void {
    checkNode(this._store, this._root);
  }
}

/** Appends as much of insert[at...] as fits into the add chunk (opening a new one if needed). */
function appendPiece(store: ChunkStore, insert: string, at: number): PieceNode {
  let c = store.addChunk;
  let room = c < 0 ? 0 : CHUNK_SIZE - store.chunks[c]!.length;
  if (room === 0) {
    c = store.pushChunk('');
    store.addChunk = c;
    room = CHUNK_SIZE;
  }
  const part = room >= insert.length - at ? (at === 0 ? insert : insert.slice(at)) : insert.slice(at, at + room);
  const nlBefore = store.newlines[c]!.length;
  const start = store.tryAppend(part);
  return leaf(c, start, part.length, nlBefore, store.newlines[c]!.length - nlBefore);
}

/** The piece whose end is exactly at document offset `pos`, or null. Allocates nothing. */
function pieceEndingAt(n: Tree, pos: number): PieceNode | null {
  while (n) {
    const ls = sizeOf(n.left);
    if (pos <= ls) {
      n = n.left;
    } else if (pos === ls + n.length) {
      return n;
    } else if (pos < ls + n.length) {
      return null;
    } else {
      pos -= ls + n.length;
      n = n.right;
    }
  }
  return null;
}

let spanStart = 0;

/** The piece containing all of [from, to) (from < to), with its document offset in spanStart; else null. */
function pieceSpanning(n: Tree, from: number, to: number): PieceNode | null {
  let base = 0;
  while (n) {
    const s = base + sizeOf(n.left);
    const e = s + n.length;
    if (to <= s) n = n.left;
    else if (from >= e) {
      base = e;
      n = n.right;
    } else if (from >= s && to <= e) {
      spanStart = s;
      return n;
    } else return null;
  }
  return null;
}

/** Path copy that gives the piece containing offset `pos` new chunk coordinates (same chunk). */
function reshapeAt(n: PieceNode, pos: number, start: number, length: number, nlStart: number, lf: number): PieceNode {
  const ls = sizeOf(n.left);
  if (pos < ls) return mk(n, reshapeAt(n.left!, pos, start, length, nlStart, lf), n.right);
  if (pos < ls + n.length) return new PieceNode(n.chunk, start, length, nlStart, lf, n.left, n.right);
  return mk(n, n.left, reshapeAt(n.right!, pos - ls - n.length, start, length, nlStart, lf));
}

/** Path copy that lengthens the piece ending at `pos` by `len` characters and `lf` line feeds. */
function growEndingAt(n: PieceNode, pos: number, len: number, lf: number): PieceNode {
  const ls = sizeOf(n.left);
  if (pos <= ls) return mk(n, growEndingAt(n.left!, pos, len, lf), n.right);
  if (pos === ls + n.length) return new PieceNode(n.chunk, n.start, n.length + len, n.nlStart, n.lf + lf, n.left, n.right);
  return mk(n, n.left, growEndingAt(n.right!, pos - ls - n.length, len, lf));
}

function flatten(n: Tree, out: PieceNode[]): void {
  while (n) {
    flatten(n.left, out);
    out.push(n);
    n = n.right;
  }
}

/** The part [a, b) of piece p, as a leaf. */
function slicePiece(store: ChunkStore, p: PieceNode, a: number, b: number): PieceNode {
  const nl = store.newlines[p.chunk]!.data;
  const end = p.nlStart + p.lf;
  const s = a === 0 ? p.nlStart : lowerBound(nl, p.start + a, p.nlStart, end);
  const e = b === p.length ? end : lowerBound(nl, p.start + b, s, end);
  return leaf(p.chunk, p.start + a, b - a, s, e - s);
}

function visitRange(store: ChunkStore, n: Tree, base: number, from: number, to: number, visit: ChunkVisitor): void {
  while (n) {
    const ll = sizeOf(n.left);
    if (from < base + ll) visitRange(store, n.left, base, from, to, visit);
    const ps = base + ll;
    const pe = ps + n.length;
    if (from < pe && to > ps) {
      const s = from > ps ? from : ps;
      const e = to < pe ? to : pe;
      visit(store.chunks[n.chunk]!, n.start + (s - ps), n.start + (e - ps));
    }
    if (to <= pe) return;
    base = pe;
    n = n.right;
  }
}

function collect(store: ChunkStore, n: Tree, base: number, from: number, to: number, out: string[]): void {
  while (n) {
    const ll = sizeOf(n.left);
    if (from < base + ll) collect(store, n.left, base, from, to, out);
    const ps = base + ll;
    const pe = ps + n.length;
    if (from < pe && to > ps) {
      const s = from > ps ? from : ps;
      const e = to < pe ? to : pe;
      out.push(store.chunks[n.chunk]!.slice(n.start + (s - ps), n.start + (e - ps)));
    }
    if (to <= pe) return;
    base = pe;
    n = n.right;
  }
}

function checkNode(store: ChunkStore, n: Tree): void {
  if (!n) return;
  checkNode(store, n.left);
  checkNode(store, n.right);
  const hl = height(n.left);
  const hr = height(n.right);
  if (Math.abs(hl - hr) > 1) throw new Error(`AVL imbalance ${hl}/${hr}`);
  if (n.length <= 0) throw new Error('empty piece');
  const text = store.chunks[n.chunk]!;
  if (n.start + n.length > text.length) throw new Error('piece out of chunk bounds');
  let lf = 0;
  for (let i = n.start; i < n.start + n.length; i++) if (text.charCodeAt(i) === LF) lf++;
  if (lf !== n.lf) throw new Error(`piece lf ${n.lf} != ${lf}`);
  const nl = store.newlines[n.chunk]!.data;
  if (lf > 0 && nl[n.nlStart] !== text.indexOf('\n', n.start)) throw new Error('bad nlStart');
}
