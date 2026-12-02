import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BLOCK_SIZE, BufferPool, ChangeSet, ChunkedLineTable, TextBuffer } from '../src/index.js';

describe('ChunkedLineTable', () => {
  it('stores per-line values in columns', () => {
    const t = new ChunkedLineTable(3000);
    const width = t.defineColumn('widthCols', Uint32Array);
    expect(t.lineCount).toBe(3000);
    expect(t.blockCount).toBe(3);
    for (let i = 0; i < 3000; i++) width.set(i, i * 2);
    expect(width.get(2999)).toBe(5998);
    expect(t.rows.get(0)).toBe(1);
    expect(t.totalRows).toBe(3000);
    expect(() => width.get(3000)).toThrow(RangeError);
    t.checkInvariants();
  });

  it('values follow their lines through inserts and deletes', () => {
    const t = new ChunkedLineTable(10);
    const col = t.defineColumn('id', Int32Array, -1);
    for (let i = 0; i < 10; i++) col.set(i, i);
    t.insertLines(5, 3);
    expect([...Array(13).keys()].map((i) => col.get(i))).toEqual([0, 1, 2, 3, 4, -1, -1, -1, 5, 6, 7, 8, 9]);
    t.deleteLines(1, 6);
    expect([...Array(7).keys()].map((i) => col.get(i))).toEqual([0, -1, 5, 6, 7, 8, 9]);
    t.checkInvariants();
  });

  it('maps rows to lines with wrapped and folded lines', () => {
    const t = new ChunkedLineTable(5000);
    t.rows.set(10, 3);
    t.rows.set(11, 0);
    t.rows.set(4000, 5);
    expect(t.totalRows).toBe(5000 + 2 - 1 + 4);
    expect(t.rowOfLine(10)).toBe(10);
    expect(t.rowOfLine(11)).toBe(13);
    expect(t.rowOfLine(12)).toBe(13);
    expect(t.lineAtRow(12)).toBe(10);
    expect(t.lineAtRow(13)).toBe(12);
    expect(t.rowOfLine(4001)).toBe(4001 + 2 - 1 + 4);
    expect(t.lineAtRow(t.totalRows + 10)).toBe(4999);
  });

  it('follows document changes', () => {
    const doc = TextBuffer.of('a\nb\nc\nd');
    const t = new ChunkedLineTable(doc.lineCount);
    const col = t.defineColumn('tag', Uint8Array);
    for (let i = 0; i < 4; i++) col.set(i, 10 + i);
    // Join lines b and c, and insert two lines after a.
    const cs = ChangeSet.of([{ from: 1, insert: '\nx\ny' }, { from: 3, to: 4 }], doc.length);
    t.applyChanges(cs, doc);
    const after = cs.apply(doc);
    expect(t.lineCount).toBe(after.lineCount);
    expect(after.toString()).toBe('a\nx\ny\nbc\nd');
    expect([...Array(5).keys()].map((i) => col.get(i))).toEqual([10, 0, 0, 11, 13]);
  });

  it('dropped columns stop working and release their buffers', () => {
    const pool = new BufferPool();
    const t = new ChunkedLineTable(2000, { bufferPool: pool });
    const live = pool.live;
    const col = t.defineColumn('lint.severity', Uint8Array);
    expect(pool.live).toBe(live + t.blockCount);
    t.dropColumn(col);
    expect(pool.live).toBe(live);
    expect(col.dropped).toBe(true);
    if (__DEV__) expect(() => col.get(0)).toThrow(/dropped/);
    expect(() => t.dropColumn(t.rows as never)).toThrow();
  });

  it('matches a naive array model under random edits', () => {
    const opArb = fc.oneof(
      fc.record({ kind: fc.constant('ins' as const), at: fc.nat(), n: fc.integer({ min: 1, max: 2500 }) }),
      fc.record({ kind: fc.constant('del' as const), at: fc.nat(), n: fc.integer({ min: 1, max: 2500 }) }),
      fc.record({ kind: fc.constant('set' as const), at: fc.nat(), n: fc.integer({ min: 0, max: 4 }) }),
    );
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 3000 }), fc.array(opArb, { maxLength: 25 }), (initial, ops) => {
        const t = new ChunkedLineTable(initial, { bufferPool: new BufferPool() });
        const id = t.defineColumn('id', Float64Array, -1);
        const model: { id: number; rows: number }[] = [];
        for (let i = 0; i < initial; i++) {
          id.set(i, i);
          model.push({ id: i, rows: 1 });
        }
        let next = initial;
        for (const op of ops) {
          if (op.kind === 'ins') {
            const at = op.at % (model.length + 1);
            t.insertLines(at, op.n);
            const fresh = [];
            for (let i = 0; i < op.n; i++) fresh.push({ id: -1, rows: 1 });
            model.splice(at, 0, ...fresh);
            for (let i = 0; i < op.n; i++) {
              id.set(at + i, next);
              model[at + i]!.id = next++;
            }
          } else if (op.kind === 'del') {
            if (model.length === 0) continue;
            const at = op.at % model.length;
            const n = Math.min(op.n, model.length - at);
            t.deleteLines(at, n);
            model.splice(at, n);
          } else if (model.length > 0) {
            const at = op.at % model.length;
            t.rows.set(at, op.n);
            model[at]!.rows = op.n;
          }
          t.checkInvariants();
        }
        expect(t.lineCount).toBe(model.length);
        let row = 0;
        for (let i = 0; i < model.length; i++) {
          expect(id.get(i)).toBe(model[i]!.id);
          expect(t.rowOfLine(i)).toBe(row);
          if (model[i]!.rows > 0) expect(t.lineAtRow(row)).toBe(i);
          row += model[i]!.rows;
        }
        expect(t.totalRows).toBe(row);
      }),
      { numRuns: 120 },
    );
  });

  it('keeps blocks bounded', () => {
    const t = new ChunkedLineTable(BLOCK_SIZE * 10);
    t.insertLines(5, BLOCK_SIZE * 3 + 17);
    t.deleteLines(100, BLOCK_SIZE * 8);
    t.checkInvariants();
    expect(t.lineCount).toBe(BLOCK_SIZE * 5 + 17);
  });
});
