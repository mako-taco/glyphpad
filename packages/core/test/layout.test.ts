import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CELL_EXTEND,
  CELL_INVISIBLE,
  CELL_NARROW,
  CELL_REGIONAL,
  CELL_WIDE,
  ChangeSet,
  INFO_CELLS,
  INFO_COLOR,
  INFO_INVISIBLE,
  INFO_MULTI,
  LONG_LINE,
  LineCells,
  LongLineCache,
  LongLineIndex,
  TextBuffer,
  UNICODE_VERSION,
  cellClass,
  cellColumnAt,
  lineColumns,
  posAtCellColumn,
  scanEnd,
  scanLine,
} from '../src/index.js';

interface Cell {
  col: number;
  off: number;
  cells: number;
  text: string;
  invisible?: true;
  color?: true;
}

function layout(doc: TextBuffer, line = 0, tab = 4, winStart = 0, winEnd = 0x7fffffff): Cell[] {
  const out = new LineCells();
  const from = doc.lineStart(line);
  const to = doc.lineEnd(line);
  scanLine(doc, from, to, tab, 0, 0, winStart, winEnd, 0x7fffffff, to, out);
  const cells: Cell[] = [];
  for (let i = 0; i < out.count; i++) {
    const info = out.info[i]!;
    const text =
      (info & INFO_MULTI) !== 0
        ? String.fromCharCode(...out.units.subarray(out.ustart[i]!, out.ustart[i]! + out.ulen[i]!))
        : String.fromCodePoint(out.cp[i]!);
    const c: Cell = { col: out.col[i]!, off: out.off[i]!, cells: info & INFO_CELLS, text };
    if (info & INFO_INVISIBLE) c.invisible = true;
    if (info & INFO_COLOR) c.color = true;
    cells.push(c);
  }
  return cells;
}

const cellsOf = (text: string, tab = 4): Cell[] => layout(TextBuffer.of(text), 0, tab);

describe('width table', () => {
  it('is generated from the pinned Unicode version', () => {
    expect(UNICODE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('classifies code points', () => {
    expect(cellClass(0x41)).toBe(CELL_NARROW);
    expect(cellClass(0xe9)).toBe(CELL_NARROW);
    expect(cellClass(0x301)).toBe(CELL_EXTEND); // combining acute
    expect(cellClass(0x200d)).toBe(CELL_EXTEND); // ZWJ
    expect(cellClass(0xfe0f)).toBe(CELL_EXTEND); // VS16
    expect(cellClass(0x1f3fd)).toBe(CELL_EXTEND); // skin tone modifier
    expect(cellClass(0x4e2d)).toBe(CELL_WIDE); // 中
    expect(cellClass(0xac00)).toBe(CELL_WIDE); // 가
    expect(cellClass(0xff21)).toBe(CELL_WIDE); // fullwidth A
    expect(cellClass(0x1f600)).toBe(CELL_WIDE); // 😀
    expect(cellClass(0x1f1fa)).toBe(CELL_REGIONAL);
    expect(cellClass(0x0)).toBe(CELL_INVISIBLE);
    expect(cellClass(0x7f)).toBe(CELL_INVISIBLE);
    expect(cellClass(0x200b)).toBe(CELL_INVISIBLE); // zero width space
    expect(cellClass(0x202e)).toBe(CELL_INVISIBLE); // bidi override
    expect(cellClass(0xff61)).toBe(CELL_NARROW); // halfwidth katakana punctuation
    expect(cellClass(0x10ffff)).toBe(CELL_NARROW);
  });
});

describe('grid layout', () => {
  it('lays out ASCII one cell per character, skipping spaces', () => {
    expect(cellsOf('a b').map((c) => [c.col, c.off, c.text])).toEqual([
      [0, 0, 'a'],
      [2, 2, 'b'],
    ]);
  });

  it('expands tabs to tab stops', () => {
    expect(cellsOf('\ta\tb', 4).map((c) => c.col)).toEqual([4, 8]);
    expect(cellsOf('ab\tc', 4).map((c) => c.col)).toEqual([0, 1, 4]);
    expect(cellsOf('ab\tc', 8).map((c) => c.col)).toEqual([0, 1, 8]);
    expect(lineColumns(TextBuffer.of('abc\t'), 0, 4, 4)).toBe(4);
  });

  it('gives wide characters two cells', () => {
    expect(cellsOf('a中b').map((c) => [c.col, c.cells])).toEqual([
      [0, 1],
      [1, 2],
      [3, 1],
    ]);
  });

  it('joins combining marks to their base', () => {
    const c = cellsOf('e\u0301x');
    expect(c.map((x) => [x.col, x.off, x.text])).toEqual([
      [0, 0, 'e\u0301'],
      [1, 2, 'x'],
    ]);
  });

  it('clusters flags, ZWJ sequences, modifiers and VS16 into colored two-cell cells', () => {
    const flag = '\u{1f1fa}\u{1f1f8}';
    const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
    const thumbs = '\u{1f44d}\u{1f3fd}';
    const heart = '\u2764\ufe0f';
    const c = cellsOf(`${flag}${family}${thumbs}${heart}.`);
    expect(c.map((x) => [x.col, x.cells, x.text, x.color ?? false])).toEqual([
      [0, 2, flag, true],
      [2, 2, family, true],
      [4, 2, thumbs, true],
      [6, 2, heart, true],
      [8, 1, '.', false],
    ]);
  });

  it('pairs regional indicators two by two', () => {
    const c = cellsOf('\u{1f1fa}\u{1f1f8}\u{1f1eb}');
    expect(c.map((x) => [x.col, x.cells])).toEqual([
      [0, 2],
      [2, 1],
    ]);
  });

  it('shows control and invisible characters as one placeholder cell', () => {
    const c = cellsOf('a\u0000b\u200bc');
    expect(c.map((x) => [x.col, x.invisible ?? false])).toEqual([
      [0, false],
      [1, true],
      [2, false],
      [3, true],
      [4, false],
    ]);
  });

  it('decodes surrogate pairs split across pieces', () => {
    const doc = TextBuffer.of('ab').replace(1, 1, '\ud83d').replace(2, 2, '\ude00');
    expect(doc.toString()).toBe('a😀b');
    expect(layout(doc).map((c) => [c.col, c.text])).toEqual([
      [0, 'a'],
      [1, '😀'],
      [3, 'b'],
    ]);
  });

  it('lays out a column window and resumes at a cluster boundary', () => {
    const doc = TextBuffer.of('中中中中abc');
    expect(layout(doc, 0, 4, 3, 7).map((c) => c.col)).toEqual([2, 4, 6]);
    const to = doc.lineEnd(0);
    scanLine(doc, 0, to, 4, 0, 0, 0, 5, 0x7fffffff, to, null);
    expect([scanEnd.off, scanEnd.col, scanEnd.done]).toEqual([3, 6, false]);
    const out = new LineCells();
    scanLine(doc, 0, to, 4, scanEnd.off, scanEnd.col, 0, 0x7fffffff, 0x7fffffff, to, out);
    expect(Array.from(out.col.subarray(0, out.count))).toEqual([6, 8, 9, 10]);
    expect(scanEnd.done).toBe(true);
  });

  it('maps between offsets and cell columns', () => {
    const doc = TextBuffer.of('x\n\ta中b');
    const line = 1;
    const start = doc.lineStart(line);
    const cols = [0, 4, 5, 7, 8];
    for (let i = 0; i <= 4; i++) expect(cellColumnAt(doc, start, start + i, 4)).toBe(cols[i]);
    expect(posAtCellColumn(doc, line, 0, 4)).toBe(start);
    expect(posAtCellColumn(doc, line, 2, 4)).toBe(start); // inside the tab: its start
    expect(posAtCellColumn(doc, line, 4, 4)).toBe(start + 1);
    expect(posAtCellColumn(doc, line, 6, 4)).toBe(start + 2); // inside 中: its start
    expect(posAtCellColumn(doc, line, 7, 4)).toBe(start + 3);
    expect(posAtCellColumn(doc, line, 99, 4)).toBe(start + 4);
  });

  it('column ↔ offset round-trips on cluster boundaries (property)', () => {
    const piece = fc.constantFrom('a', ' ', '\t', '中', 'e\u0301', '😀', '\u{1f1fa}\u{1f1f8}', '\u0007', '\u{1f44d}\u{1f3fd}');
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), fc.integer({ min: 1, max: 8 }), (parts, tab) => {
        const doc = TextBuffer.of(parts.join(''));
        let off = 0;
        for (const p of parts) {
          const col = cellColumnAt(doc, 0, off, tab);
          expect(posAtCellColumn(doc, 0, col, tab)).toBe(off);
          off += p.length;
        }
        expect(cellColumnAt(doc, 0, off, tab)).toBe(lineColumns(doc, 0, off, tab));
      }),
    );
  });
});

describe('long lines', () => {
  it('builds checkpoints lazily and resumes inside the line', () => {
    const text = '中a'.repeat(10_000); // 20,000 units, 30,000 columns
    const doc = TextBuffer.of(text);
    const idx = new LongLineIndex();
    idx.reset(doc, 0, doc.length, 4);
    expect(idx.done).toBe(false);
    expect(doc.length).toBeGreaterThan(LONG_LINE);
    idx.resumeFor(9000);
    expect(idx.done).toBe(false);
    let checked = 0;
    for (let k = 0; k < idx.count; k++) {
      expect(cellColumnAt(doc, 0, idx.ckOff[k]!, 4)).toBe(idx.ckCol[k]);
      checked++;
    }
    expect(checked).toBeGreaterThan(1);
    while (idx.step());
    expect(idx.columns).toBe(30_000);
    const out = new LineCells();
    scanLine(doc, 0, doc.length, 4, idx.ckOff[2]!, idx.ckCol[2]!, 0, 0x7fffffff, 0x7fffffff, doc.length, out);
    expect(out.col[0]).toBe(idx.ckCol[2]);
  });

  it('estimates columns until scanned and recognizes simple lines', () => {
    const doc = TextBuffer.of('x'.repeat(20_000));
    const idx = new LongLineIndex();
    idx.reset(doc, 0, doc.length, 4);
    expect(idx.columns).toBe(20_000);
    while (idx.step());
    expect(idx.simple).toBe(true);
    expect(idx.columns).toBe(20_000);
  });

  it('cache maps entries through edits and drops edited lines', () => {
    const line = 'y'.repeat(5000);
    const doc = TextBuffer.of(`ab\n${line}\ncd`);
    const cache = new LongLineCache(2);
    const e = cache.get(doc, 3, 3 + 5000, 4);
    expect(cache.get(doc, 3, 5003, 4)).toBe(e);
    const ins = ChangeSet.of({ from: 0, insert: 'zz' }, doc.length);
    const doc2 = ins.apply(doc);
    cache.mapChanges(ins, doc2);
    expect([e.from, e.to, e.doc]).toEqual([5, 5005, doc2]);
    const edit = ChangeSet.of({ from: 100, to: 101, insert: 'q' }, doc2.length);
    cache.mapChanges(edit, edit.apply(doc2));
    expect(e.doc).toBe(null);
  });
});
