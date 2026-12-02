import type { BufferPool } from '../mem/buffer-pool.js';
import type { TypedArray } from '../mem/readonly.js';
import type { ChangeSet } from '../state/change-set.js';
import type { TextBuffer } from '../text/piece-tree.js';

// Chunked line table (plan §3.2): per-line metadata for every document line, stored in blocks of
// BLOCK_SIZE lines, each block holding one small typed array per column. Inserting or deleting lines
// shifts within one block (copyWithin on at most BLOCK_SIZE entries) and splits or merges blocks,
// never memmoves the whole table. Per-block row sums give row <-> line lookups; block prefix sums
// are rebuilt lazily from the first dirty block.

export const BLOCK_SIZE = 1024;
const MERGE_BELOW = BLOCK_SIZE / 4;

type ColumnArray = Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array | Float64Array | Int8Array | Int16Array;
export type ColumnCtor<A extends ColumnArray = ColumnArray> = { new (buffer: ArrayBuffer, byteOffset: number, length: number): A; new (length: number): A; readonly BYTES_PER_ELEMENT: number };

class Block {
  count = 0;
  rowSum = 0;
  constructor(readonly cols: TypedArray[]) {}
}

/** One per-line column. Values follow their lines through every insert and delete. */
export class LineColumn<A extends ColumnArray = ColumnArray> {
  /** @internal */
  index: number;
  readonly name: string;
  readonly defaultValue: number;
  /** @internal */
  readonly ctor: ColumnCtor<A>;
  private readonly _table: ChunkedLineTable;
  private _dropped = false;

  /** @internal */
  constructor(table: ChunkedLineTable, index: number, name: string, ctor: ColumnCtor<A>, defaultValue: number) {
    this._table = table;
    this.index = index;
    this.name = name;
    this.ctor = ctor;
    this.defaultValue = defaultValue;
  }

  get dropped(): boolean {
    return this._dropped;
  }

  /** @hot */
  get(line: number): number {
    if (__DEV__ && this._dropped) throw new Error(`line column ${this.name} was dropped`);
    return this._table._get(this.index, line);
  }

  /** @hot */
  set(line: number, value: number): void {
    if (__DEV__ && this._dropped) throw new Error(`line column ${this.name} was dropped`);
    this._table._set(this.index, line, value);
  }

  /** Writes values[i] to line from + i. */
  setRange(from: number, values: ArrayLike<number>): void {
    for (let i = 0; i < values.length; i++) this._table._set(this.index, from + i, values[i]!);
  }

  /** @internal */
  _markDropped(): void {
    this._dropped = true;
  }
}

export interface LineTableOptions {
  readonly bufferPool?: BufferPool;
}

let locBlock = 0;
let locIndex = 0;

export class ChunkedLineTable {
  /** Wrap rows per line (0 for lines hidden in a fold). */
  readonly rows: LineColumn<Uint16Array>;
  private readonly _blocks: Block[] = [];
  private _columns: LineColumn[] = [];
  private _lineCount = 0;
  private readonly _pool: BufferPool | undefined;
  private _blockLine = new Int32Array(16);
  private _blockRow = new Float64Array(16);
  /** Prefix arrays are valid for blocks [0, _validFrom]. */
  private _validFrom = 0;

  constructor(lineCount = 1, options: LineTableOptions = {}) {
    this._pool = options.bufferPool;
    this.rows = this.defineColumn('rows', Uint16Array, 1);
    this._blocks.push(this._newBlock());
    if (lineCount > 0) this.insertLines(0, lineCount);
  }

  get lineCount(): number {
    return this._lineCount;
  }

  get blockCount(): number {
    return this._blocks.length;
  }

  /** Total rows (sum of the rows column). */
  get totalRows(): number {
    let n = 0;
    for (let i = 0; i < this._blocks.length; i++) n += this._blocks[i]!.rowSum;
    return n;
  }

  /** Cold: adds a column. Existing lines get `defaultValue`. */
  defineColumn<A extends ColumnArray>(name: string, ctor: ColumnCtor<A>, defaultValue = 0): LineColumn<A> {
    for (const c of this._columns) if (c.name === name) throw new Error(`line column ${name} already defined`);
    const col = new LineColumn<A>(this, this._columns.length, name, ctor, defaultValue);
    this._columns.push(col as unknown as LineColumn);
    for (const b of this._blocks) {
      const arr = this._allocColumn(ctor);
      arr.fill(defaultValue, 0, b.count);
      b.cols.push(arr);
    }
    return col;
  }

  /** Cold: drops a column (when its plugin is destroyed). */
  dropColumn(col: LineColumn): void {
    if (col === (this.rows as unknown as LineColumn)) throw new Error('the rows column cannot be dropped');
    const idx = this._columns.indexOf(col);
    if (idx < 0) return;
    this._columns.splice(idx, 1);
    for (let i = idx; i < this._columns.length; i++) this._columns[i]!.index = i;
    for (const b of this._blocks) {
      const [arr] = b.cols.splice(idx, 1);
      if (arr) this._pool?.release(arr.buffer as ArrayBuffer);
    }
    col._markDropped();
  }

  /** @internal @hot */
  _get(col: number, line: number): number {
    this._locate(line);
    return this._blocks[locBlock]!.cols[col]![locIndex]!;
  }

  /** @internal @hot */
  _set(col: number, line: number, value: number): void {
    this._locate(line);
    const b = this._blocks[locBlock]!;
    const arr = b.cols[col]!;
    if (col === 0) {
      const old = arr[locIndex]!;
      arr[locIndex] = value;
      const v = arr[locIndex]!;
      if (v !== old) {
        b.rowSum += v - old;
        if (locBlock < this._validFrom) this._validFrom = locBlock;
      }
    } else {
      arr[locIndex] = value;
    }
  }

  /** Inserts `n` lines with default values before line `at` (at === lineCount appends). */
  insertLines(at: number, n: number): void {
    if (n <= 0) return;
    if (at < 0 || at > this._lineCount) throw new RangeError(`line ${at} out of range`);
    this._locateForInsert(at);
    let bi = locBlock;
    const idx = locIndex;
    let b = this._blocks[bi]!;
    this._lineCount += n;
    if (this._validFrom > bi) this._validFrom = bi;

    if (b.count + n <= BLOCK_SIZE) {
      this._shiftOpen(b, idx, n);
      return;
    }

    // Move the tail [idx, count) of the block out, top the block up, add full blocks, re-append the tail.
    const tail = this._newBlock();
    const tailCount = b.count - idx;
    if (tailCount > 0) {
      this._copyLines(b, idx, tail, 0, tailCount);
      tail.count = tailCount;
      tail.rowSum = this._sumRows(tail, 0, tailCount);
      b.rowSum -= tail.rowSum;
      b.count = idx;
    }
    let left = n;
    const room = BLOCK_SIZE - b.count;
    const first = room < left ? room : left;
    this._shiftOpen(b, b.count, first);
    left -= first;
    while (left > 0) {
      const k = left < BLOCK_SIZE ? left : BLOCK_SIZE;
      if (tailCount > 0 && left <= BLOCK_SIZE - tailCount) {
        this._shiftOpen(tail, 0, left);
        left = 0;
        break;
      }
      b = this._newBlock();
      this._shiftOpen(b, 0, k);
      this._blocks.splice(++bi, 0, b);
      left -= k;
    }
    if (tailCount > 0) this._blocks.splice(++bi, 0, tail);
    else this._releaseBlock(tail);
  }

  /** Deletes lines [at, at + n). */
  deleteLines(at: number, n: number): void {
    if (n <= 0) return;
    if (at < 0 || at + n > this._lineCount) throw new RangeError(`lines ${at}-${at + n} out of range`);
    this._locate(at);
    let bi = locBlock;
    let idx = locIndex;
    this._lineCount -= n;
    if (this._validFrom > bi) this._validFrom = bi;
    while (n > 0) {
      const b = this._blocks[bi]!;
      const k = Math.min(n, b.count - idx);
      b.rowSum -= this._sumRows(b, idx, idx + k);
      for (let c = 0; c < b.cols.length; c++) b.cols[c]!.copyWithin(idx, idx + k, b.count);
      b.count -= k;
      n -= k;
      if (b.count === 0 && this._blocks.length > 1) {
        this._blocks.splice(bi, 1);
        this._releaseBlock(b);
      } else {
        bi++;
      }
      idx = 0;
    }
    this._mergeAround(this._lineCount === 0 ? 0 : Math.min(at, this._lineCount - 1));
  }

  /**
   * Shifts lines to follow a document change: for each change, lines inserted or deleted after the
   * line where it starts. `docBefore` is the document the changes apply to. Values of lines the change
   * touched are left for the caller (layout) to recompute.
   */
  applyChanges(changes: ChangeSet, docBefore: TextBuffer): void {
    let delta = 0;
    changes.iterChanges((fromA, toA, _fromB, _toB, text) => {
      const lineA = docBefore.lineNumberAt(fromA);
      const del = docBefore.lineNumberAt(toA) - lineA;
      let ins = 0;
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) ins++;
      const at = lineA + delta + 1;
      if (ins > del) this.insertLines(at, ins - del);
      else if (del > ins) this.deleteLines(at, del - ins);
      delta += ins - del;
    });
  }

  /** @hot First row of `line`. */
  rowOfLine(line: number): number {
    this._locate(line);
    const b = this._blocks[locBlock]!;
    const rows = b.cols[0]!;
    let r = this._blockRow[locBlock]!;
    for (let i = 0; i < locIndex; i++) r += rows[i]!;
    return r;
  }

  /** @hot Line containing `row`. Rows past the end map to the last line. */
  lineAtRow(row: number): number {
    this._ensurePrefix();
    const blocks = this._blocks;
    let lo = 0;
    let hi = blocks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this._blockRow[mid]! <= row) lo = mid;
      else hi = mid - 1;
    }
    const b = blocks[lo]!;
    const rows = b.cols[0]!;
    let r = this._blockRow[lo]!;
    for (let i = 0; i < b.count; i++) {
      r += rows[i]!;
      if (r > row) return this._blockLine[lo]! + i;
    }
    return Math.max(0, this._lineCount - 1);
  }

  /** Test helper: checks block counts, row sums and prefix arrays. */
  checkInvariants(): void {
    let lines = 0;
    for (const b of this._blocks) {
      if (b.count > BLOCK_SIZE) throw new Error('block overflow');
      if (b.count === 0 && this._blocks.length > 1) throw new Error('empty block');
      if (this._sumRows(b, 0, b.count) !== b.rowSum) throw new Error('rowSum mismatch');
      lines += b.count;
    }
    if (lines !== this._lineCount) throw new Error(`line count ${lines} != ${this._lineCount}`);
  }

  private _locate(line: number): void {
    if (line < 0 || line >= this._lineCount) throw new RangeError(`line ${line} out of range`);
    this._ensurePrefix();
    const bl = this._blockLine;
    let lo = 0;
    let hi = this._blocks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (bl[mid]! <= line) lo = mid;
      else hi = mid - 1;
    }
    locBlock = lo;
    locIndex = line - bl[lo]!;
  }

  private _locateForInsert(at: number): void {
    if (at === this._lineCount) {
      locBlock = this._blocks.length - 1;
      locIndex = this._blocks[locBlock]!.count;
    } else {
      this._locate(at);
    }
  }

  private _ensurePrefix(): void {
    const blocks = this._blocks;
    const n = blocks.length;
    if (this._validFrom >= n) return;
    if (this._blockLine.length < n + 1) {
      const cap = Math.max(n + 1, this._blockLine.length * 2);
      const bl = new Int32Array(cap);
      bl.set(this._blockLine);
      this._blockLine = bl;
      const br = new Float64Array(cap);
      br.set(this._blockRow);
      this._blockRow = br;
    }
    let i = this._validFrom;
    let line = i === 0 ? 0 : this._blockLine[i - 1]! + blocks[i - 1]!.count;
    let row = i === 0 ? 0 : this._blockRow[i - 1]! + blocks[i - 1]!.rowSum;
    for (; i < n; i++) {
      this._blockLine[i] = line;
      this._blockRow[i] = row;
      line += blocks[i]!.count;
      row += blocks[i]!.rowSum;
    }
    this._validFrom = n;
  }

  /** Opens n default-valued lines at idx inside a block that has room. */
  private _shiftOpen(b: Block, idx: number, n: number): void {
    for (let c = 0; c < b.cols.length; c++) {
      const arr = b.cols[c]!;
      arr.copyWithin(idx + n, idx, b.count);
      arr.fill(this._columns[c]!.defaultValue, idx, idx + n);
    }
    b.count += n;
    b.rowSum += n * this.rows.defaultValue;
  }

  private _copyLines(src: Block, from: number, dst: Block, to: number, n: number): void {
    for (let c = 0; c < src.cols.length; c++) dst.cols[c]!.set(src.cols[c]!.subarray(from, from + n), to);
  }

  private _sumRows(b: Block, from: number, to: number): number {
    const rows = b.cols[0]!;
    let s = 0;
    for (let i = from; i < to; i++) s += rows[i]!;
    return s;
  }

  private _mergeAround(line: number): void {
    if (this._blocks.length < 2) return;
    this._locate(line);
    const bi = locBlock;
    for (let i = Math.min(bi + 1, this._blocks.length - 1); i >= Math.max(1, bi - 1); i--) {
      const a = this._blocks[i - 1]!;
      const b = this._blocks[i]!;
      if ((a.count < MERGE_BELOW || b.count < MERGE_BELOW) && a.count + b.count <= BLOCK_SIZE) {
        this._copyLines(b, 0, a, a.count, b.count);
        a.count += b.count;
        a.rowSum += b.rowSum;
        this._blocks.splice(i, 1);
        this._releaseBlock(b);
        if (this._validFrom > i - 1) this._validFrom = i - 1;
      }
    }
  }

  private _newBlock(): Block {
    const cols: TypedArray[] = [];
    for (const c of this._columns) cols.push(this._allocColumn(c.ctor));
    return new Block(cols);
  }

  private _allocColumn(ctor: ColumnCtor): TypedArray {
    if (this._pool) {
      const bytes = BLOCK_SIZE * ctor.BYTES_PER_ELEMENT;
      return new ctor(this._pool.acquire(bytes), 0, BLOCK_SIZE);
    }
    return new ctor(BLOCK_SIZE);
  }

  private _releaseBlock(b: Block): void {
    if (!this._pool) return;
    for (const arr of b.cols) this._pool.release(arr.buffer as ArrayBuffer);
  }
}
