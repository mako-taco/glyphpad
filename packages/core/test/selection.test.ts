import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ChangeSet, SelectionBuilder, SelectionSet } from '../src/index.js';

interface R {
  anchor: number;
  head: number;
}

/** Reference normalization: sort by from, merge overlapping ranges, and touching ones when either is a cursor. */
function naiveNormalize(ranges: R[], main: number): { ranges: R[]; main: number } {
  const tagged = ranges.map((r, i) => ({ ...r, i, from: Math.min(r.anchor, r.head), to: Math.max(r.anchor, r.head) }));
  tagged.sort((a, b) => a.from - b.from || a.i - b.i);
  const out: (R & { from: number; to: number; isMain: boolean })[] = [];
  for (const t of tagged) {
    const prev = out[out.length - 1];
    if (prev && (t.from < prev.to || (t.from === prev.to && (t.anchor === t.head || prev.anchor === prev.head)))) {
      const to = Math.max(prev.to, t.to);
      const backward = prev.head < prev.anchor;
      prev.anchor = backward ? to : prev.from;
      prev.head = backward ? prev.from : to;
      prev.to = to;
      prev.isMain ||= t.i === main;
    } else {
      out.push({ anchor: t.anchor, head: t.head, from: t.from, to: t.to, isMain: t.i === main });
    }
  }
  return { ranges: out.map(({ anchor, head }) => ({ anchor, head })), main: out.findIndex((r) => r.isMain) };
}

describe('SelectionSet', () => {
  it('sorts, merges and tracks the main range', () => {
    const s = SelectionSet.fromRanges(
      [
        { anchor: 10, head: 12 },
        { anchor: 1, head: 1 },
        { anchor: 11, head: 15 },
        { anchor: 1, head: 1 },
      ],
      0,
    );
    expect(s.count).toBe(2);
    expect(s.ranges).toEqual([
      { anchor: 1, head: 1 },
      { anchor: 10, head: 15 },
    ]);
    expect(s.main).toBe(1);
    expect(s.from(1)).toBe(10);
    expect(s.to(1)).toBe(15);
    expect(s.isEmpty(0)).toBe(true);
  });

  it('keeps backward direction when merging and drops goal columns of merged ranges', () => {
    const s = SelectionSet.fromArrays([5, 4], [2, 8], 2, 0, [3, 4]);
    expect(s.ranges).toEqual([{ anchor: 8, head: 2 }]);
    expect(s.goalCol(0)).toBe(-1);
    const t = SelectionSet.fromArrays([1, 5], [1, 5], 2, 1, [7, -1]);
    expect(t.goalCol(0)).toBe(7);
  });

  it('exposes bulk typed-array reads', () => {
    const s = new SelectionBuilder().add(3).add(7, 9).finish();
    expect(Array.from(s.anchors())).toEqual([3, 7]);
    expect(Array.from(s.heads())).toEqual([3, 9]);
    expect(Array.from(s.goalCols())).toEqual([-1, -1]);
  });

  it('maps through changes', () => {
    // cursor at 2, range 4-6; insert "XX" at 2 and at 4.
    const s = SelectionSet.fromRanges([{ anchor: 2, head: 2 }, { anchor: 4, head: 6 }]);
    const cs = ChangeSet.of([{ from: 2, insert: 'XX' }, { from: 4, insert: 'YY' }], 8);
    const m = s.map(cs);
    expect(m.ranges).toEqual([
      { anchor: 2, head: 2 },
      { anchor: 8, head: 10 },
    ]);
    // deleting a range collapses it into a cursor
    const del = ChangeSet.of({ from: 3, to: 7 }, 8);
    expect(SelectionSet.range(6, 4).map(del).ranges).toEqual([{ anchor: 3, head: 3 }]);
  });

  it('JSON round trip and equality', () => {
    const s = SelectionSet.fromRanges([{ anchor: 1, head: 3, goalColumn: 4 }, { anchor: 9, head: 9 }], 0);
    const back = SelectionSet.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
    expect(back.eq(s)).toBe(true);
    expect(SelectionSet.cursor(1).eq(SelectionSet.cursor(2))).toBe(false);
  });

  it('matches the reference normalization', () => {
    const rangeArb = fc.record({ anchor: fc.nat(40), head: fc.nat(40) });
    fc.assert(
      fc.property(fc.array(rangeArb, { minLength: 1, maxLength: 30 }), fc.nat(), (ranges, m) => {
        const main = m % ranges.length;
        const b = new SelectionBuilder();
        for (const r of ranges) b.add(r.anchor, r.head);
        const s = b.finish(main);
        const ref = naiveNormalize(ranges, main);
        expect(s.ranges).toEqual(ref.ranges);
        expect(s.main).toBe(ref.main);
        for (let i = 1; i < s.count; i++) {
          if (s.isEmpty(i) || s.isEmpty(i - 1)) expect(s.from(i)).toBeGreaterThan(s.to(i - 1));
          else expect(s.from(i)).toBeGreaterThanOrEqual(s.to(i - 1));
        }
      }),
      { numRuns: 500 },
    );
  });

  it('normalizes 10k cursors quickly', () => {
    const n = 10_000;
    const a = new Uint32Array(n);
    for (let i = 0; i < n; i++) a[i] = (n - i) * 3;
    const t0 = performance.now();
    const s = SelectionSet.fromArrays(a, a, n, 0);
    const cs = ChangeSet.of({ from: 0, insert: 'x' }, n * 3 + 1);
    const m = s.map(cs);
    const dt = performance.now() - t0;
    expect(m.count).toBe(n);
    expect(m.main).toBe(n - 1);
    expect(dt).toBeLessThan(250);
  });
});
