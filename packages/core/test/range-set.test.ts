import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BLOCK_CHUNKS, CHUNK_RANGES, ChangeSet, RangeCursor, RangeSet, RangeSetBuilder, type ChangeSpec } from '../src/index.js';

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
    const [before] = set.blocks;
    const [after] = mapped.blocks;
    expect(after!.chunks[0]).toBe(before!.chunks[0]);
    expect(after!.chunks[1]).toBe(before!.chunks[1]);
    expect(after!.chunks[2]).not.toBe(before!.chunks[2]);
    expect(after!.chunks[3]).toBe(before!.chunks[3]);
    expect(mapped.bases[0]! + after!.bases[3]!).toBe(set.bases[0]! + before!.bases[3]! + 3);
  });

  it('shares untouched blocks and shifts only their base', () => {
    const b = new RangeSetBuilder();
    const n = CHUNK_RANGES * BLOCK_CHUNKS * 3;
    for (let i = 0; i < n; i++) b.add(i * 2, i * 2 + 1, 1);
    const set = b.finish();
    expect(set.blocks.length).toBe(3);
    const editAt = CHUNK_RANGES * BLOCK_CHUNKS * 2 + 11; // inside block 1
    const mapped = set.map(ChangeSet.of({ from: editAt, insert: 'xyz' }, n * 2));
    expect(mapped.blocks[0]).toBe(set.blocks[0]);
    expect(mapped.blocks[1]).not.toBe(set.blocks[1]);
    expect(mapped.blocks[2]).toBe(set.blocks[2]);
    expect(mapped.bases[2]).toBe(set.bases[2]! + 3);
    expect(mapped.size).toBe(n);
    // Cursor seeks land in the right block and chunk.
    const c = mapped.cursor(set.bases[2]! + 3 + 41);
    expect(c.next()).toBe(true);
    expect(c.from).toBe(set.bases[2]! + 3 + 40);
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
      { numRuns: 1000 },
    );
  });
});

describe('RangeSet.map ordering', () => {
  it('keeps ranges sorted when mixed assoc reorders them inside a replaced region', () => {
    const set = build([
      { from: 6, to: 8, value: 0 },
      { from: 6, to: 6, value: 1 },
    ]);
    const got = set.map(ChangeSet.of([{ from: 5, to: 7, insert: ' ' }], 20)).toArray();
    expect(got).toEqual([
      { from: 5, to: 5, value: 1 },
      { from: 6, to: 7, value: 0 },
    ]);
  });

  it('keeps ranges sorted across a chunk boundary inside one edit', () => {
    const ranges: { from: number; to: number; value: number }[] = [];
    // Fill the first chunk so the reordering pair straddles chunks 0 and 1.
    for (let i = 0; i < 255; i++) ranges.push({ from: 0, to: 1, value: 2 });
    ranges.push({ from: 6, to: 8, value: 0 }, { from: 6, to: 6, value: 1 });
    const got = build(ranges).map(ChangeSet.of([{ from: 5, to: 7, insert: ' ' }], 20)).toArray();
    for (let i = 1; i < got.length; i++) expect(got[i]!.from).toBeGreaterThanOrEqual(got[i - 1]!.from);
    expect(got.slice(-2)).toEqual([
      { from: 5, to: 5, value: 1 },
      { from: 6, to: 7, value: 0 },
    ]);
  });
});

describe('RangeSet.map across blocks', () => {
  it('matches per-range mapping on multi-block sets', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(fc.tuple(fc.nat(400_000), fc.nat(40), fc.nat(3), fc.boolean()), { minLength: 1, maxLength: 12 }),
        (seed, rawChanges) => {
          // ~50k ranges -> ~4 blocks; deterministic layout from the seed, with points and overlaps.
          let x = seed;
          const rand = () => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0) / 4294967296);
          const ranges: { from: number; to: number; value: number }[] = [];
          let pos = 0;
          for (let i = 0; i < 50_000; i++) {
            pos += Math.floor(rand() * 16);
            ranges.push({ from: pos, to: pos + (rand() < 0.2 ? 0 : Math.floor(rand() * 30)), value: i % 9 });
          }
          const len = pos + 64;
          rawChanges.sort((a, b) => a[0] - b[0]);
          const specs: ChangeSpec[] = [];
          let at = 0;
          for (const [f, w, ins, del] of rawChanges) {
            const from = Math.min(f % len, len);
            if (from < at) continue;
            const to = Math.min(len, from + (del ? w : 0));
            specs.push({ from, to, insert: 'q'.repeat(ins) });
            at = to;
          }
          const cs = ChangeSet.of(specs, len);
          const set = build(ranges);
          const expected: string[] = [];
          for (const r of ranges) {
            if (r.from === r.to) {
              const p = cs.mapPos(r.from, -1);
              expected.push(key({ from: p, to: p, value: r.value }));
            } else {
              const f = cs.mapPos(r.from, 1);
              const t = cs.mapPos(r.to, -1);
              if (t > f) expected.push(key({ from: f, to: t, value: r.value }));
            }
          }
          const mapped = set.map(cs);
          const got = mapped.toArray();
          expect(mapped.size).toBe(got.length);
          expect(got.map(key).sort()).toEqual(expected.sort());
          for (let i = 1; i < got.length; i++) expect(got[i]!.from).toBeGreaterThanOrEqual(got[i - 1]!.from);
          // Seeking from any position yields exactly the ranges ending at or after it.
          const c = new RangeCursor();
          for (let probe = 0; probe < 20; probe++) {
            const p = Math.floor(rand() * (len + 10));
            mapped.cursor(p, c);
            const first = got.find((r) => r.to >= p);
            expect(c.next()).toBe(first !== undefined);
            if (first) expect([c.from, c.to, c.valueId]).toEqual([first.from, first.to, first.value]);
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
