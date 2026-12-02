import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CHUNK_RANGES, ChangeSet, RangeCursor, RangeSet, RangeSetBuilder, type ChangeSpec } from '../src/index.js';

const key = (x: { from: number; to: number; value: number }) => `${x.from}:${x.to}:${x.value}`;

function build(ranges: { from: number; to: number; value: number }[]): RangeSet {
  const b = new RangeSetBuilder();
  for (const r of [...ranges].sort((x, y) => x.from - y.from)) b.add(r.from, r.to, r.value);
  return b.finish();
}

describe('RangeSet', () => {
  it('builds chunks and iterates with a reusable cursor', () => {
    const b = new RangeSetBuilder();
    for (let i = 0; i < CHUNK_RANGES * 2 + 5; i++) b.add(i * 10, i * 10 + 5, i % 7);
    const set = b.finish();
    expect(set.size).toBe(CHUNK_RANGES * 2 + 5);
    expect(set.chunkCount).toBe(3);
    const c = new RangeCursor();
    set.cursor(103, c);
    expect(c.next()).toBe(true);
    expect([c.from, c.to, c.valueId]).toEqual([100, 105, 3]);
    expect(set.cursor(106, c)).toBe(c);
    c.next();
    expect(c.from).toBe(110);
    let n = 0;
    set.cursor(0, c);
    while (c.next()) n++;
    expect(n).toBe(set.size);
    expect(RangeSet.empty.cursor().next()).toBe(false);
    expect(() => new RangeSetBuilder().add(5, 6, 0).add(4, 6, 0)).toThrow(RangeError);
  });

  it('shares untouched chunks when mapping', () => {
    const b = new RangeSetBuilder();
    for (let i = 0; i < CHUNK_RANGES * 4; i++) b.add(i * 4, i * 4 + 2, 1);
    const set = b.finish();
    const editAt = CHUNK_RANGES * 4 * 2 + 1; // inside chunk 2
    const mapped = set.map(ChangeSet.of({ from: editAt, insert: 'xyz' }, CHUNK_RANGES * 16));
    expect(mapped.chunks[0]).toBe(set.chunks[0]);
    expect(mapped.chunks[1]).toBe(set.chunks[1]);
    expect(mapped.chunks[2]).not.toBe(set.chunks[2]);
    expect(mapped.chunks[3]).toBe(set.chunks[3]);
    expect(mapped.bases[3]).toBe(set.bases[3]! + 3);
  });

  it('drops collapsed ranges and keeps marks from growing at their edges', () => {
    const set = build([
      { from: 2, to: 4, value: 1 },
      { from: 6, to: 6, value: 2 },
      { from: 8, to: 9, value: 3 },
    ]);
    const cs = ChangeSet.of([{ from: 2, insert: 'A' }, { from: 4, insert: 'B' }, { from: 8, to: 9 }], 10);
    expect(set.map(cs).toArray()).toEqual([
      { from: 3, to: 5, value: 1 },
      { from: 8, to: 8, value: 2 },
    ]);
  });

  it('matches mapping each range individually', () => {
    const len = 200;
    const rangeArb = fc.tuple(fc.nat(len), fc.nat(20), fc.nat(5)).map(([f, w, v]) => ({ from: f, to: Math.min(len, f + w), value: v }));
    const changeArb = fc.array(fc.tuple(fc.nat(len), fc.nat(10), fc.string({ maxLength: 4 })), { maxLength: 8 }).map((raw) => {
      raw.sort((a, b) => a[0] - b[0]);
      const out: ChangeSpec[] = [];
      let pos = 0;
      for (const [f, w, s] of raw) {
        if (f < pos) continue;
        const to = Math.min(len, f + w);
        out.push({ from: f, to, insert: s });
        pos = to;
      }
      return out;
    });
    fc.assert(
      fc.property(fc.array(rangeArb, { maxLength: 700 }), changeArb, (ranges, changes) => {
        const set = build(ranges);
        const cs = ChangeSet.of(changes, len);
        const expected = [];
        for (const r of [...ranges].sort((x, y) => x.from - y.from)) {
          if (r.from === r.to) {
            const p = cs.mapPos(r.from, -1);
            expected.push({ from: p, to: p, value: r.value });
          } else {
            const f = cs.mapPos(r.from, 1);
            const t = cs.mapPos(r.to, -1);
            if (t > f) expected.push({ from: f, to: t, value: r.value });
          }
        }
        const got = set.map(cs).toArray();
        expect(got.map(key).sort()).toEqual(expected.map(key).sort());
        for (let i = 1; i < got.length; i++) expect(got[i]!.from).toBeGreaterThanOrEqual(got[i - 1]!.from);
      }),
      { numRuns: 200 },
    );
  });
});
