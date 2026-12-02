import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ChangeSet, ChangeSetBuilder, TextBuffer, type ChangeSpec } from '../src/index.js';

const textArb = fc.string({ unit: fc.constantFrom('a', 'b', '\n', 'é'), maxLength: 6 });

/** Random non-overlapping changes for a document of `len`. */
function changesArb(len: number): fc.Arbitrary<ChangeSpec[]> {
  return fc.array(fc.tuple(fc.nat(len), fc.nat(len), textArb), { maxLength: 6 }).map((raw) => {
    const points = raw.map(([a, b, t]) => ({ from: Math.min(a, b), to: Math.max(a, b), insert: t }));
    points.sort((x, y) => x.from - y.from);
    const out: ChangeSpec[] = [];
    let pos = 0;
    for (const p of points) {
      if (p.from < pos) continue;
      out.push(p);
      pos = p.to;
    }
    return out;
  });
}

function applyNaive(doc: string, changes: readonly ChangeSpec[]): string {
  let out = '';
  let pos = 0;
  for (const c of [...changes].sort((a, b) => a.from - b.from)) {
    out += doc.slice(pos, c.from) + (c.insert ?? '');
    pos = c.to ?? c.from;
  }
  return out + doc.slice(pos);
}

const docAndChanges = textArb
  .chain((doc) => fc.tuple(fc.constant(doc), changesArb(doc.length)))
  .chain(([doc, a]) => {
    const mid = applyNaive(doc, a);
    return fc.tuple(fc.constant(doc), fc.constant(a), changesArb(mid.length));
  });

/** Reference: the plain linear scan mapPos used before the change index. */
function linear(cs: ChangeSet, pos: number, assoc: number): number {
  const s = cs.sections;
  let posA = 0;
  let posB = 0;
  for (let i = 0; i < s.length; i += 2) {
    const len = s[i]!;
    const ins = s[i + 1]!;
    const endA = posA + len;
    if (ins < 0) {
      if (endA > pos) return posB + (pos - posA);
      posB += len;
    } else {
      if (endA > pos || (endA === pos && assoc < 0 && len === 0)) return pos === posA || assoc < 0 ? posB : posB + ins;
      posB += ins;
    }
    posA = endA;
  }
  return posB + (pos - posA);
}

describe('ChangeSet', () => {
  it('builds canonical sections and applies', () => {
    const doc = TextBuffer.of('hello world');
    const cs = ChangeSet.of(
      [
        { from: 6, to: 11, insert: 'there' },
        { from: 0, insert: '> ' },
      ],
      doc.length,
    );
    expect(cs.length).toBe(11);
    expect(cs.newLength).toBe(13);
    expect(cs.changeCount).toBe(2);
    expect(cs.apply(doc).toString()).toBe('> hello there');
    expect(cs.toJSON()).toEqual([[0, '> '], 6, [5, 'there']]);
    expect(ChangeSet.fromJSON(cs.toJSON()).sections).toEqual(cs.sections);
    expect(ChangeSet.empty(5).empty).toBe(true);
  });

  it('keeps insertion order at one position and rejects overlaps', () => {
    const cs = ChangeSet.of(
      [
        { from: 1, insert: 'a' },
        { from: 1, insert: 'b' },
      ],
      2,
    );
    expect(cs.apply(TextBuffer.of('xy')).toString()).toBe('xaby');
    expect(() => ChangeSet.of([{ from: 0, to: 2 }, { from: 1, to: 3 }], 4)).toThrow(RangeError);
    expect(() => ChangeSet.of({ from: 0, to: 5 }, 4)).toThrow(RangeError);
  });

  it('maps positions with assoc', () => {
    // "abcdef": insert "XX" at 2, replace 3-5 ("de") with "Q".
    const cs = ChangeSet.of([{ from: 2, insert: 'XX' }, { from: 3, to: 5, insert: 'Q' }], 6);
    expect(cs.apply(TextBuffer.of('abcdef')).toString()).toBe('abXXcQf');
    expect(cs.mapPos(0)).toBe(0);
    expect(cs.mapPos(2, -1)).toBe(2);
    expect(cs.mapPos(2, 1)).toBe(4);
    expect(cs.mapPos(3, -1)).toBe(5);
    expect(cs.mapPos(3, 1)).toBe(5);
    expect(cs.mapPos(4, -1)).toBe(5);
    expect(cs.mapPos(4, 1)).toBe(6);
    expect(cs.mapPos(5, -1)).toBe(6);
    expect(cs.mapPos(6)).toBe(7);
    expect(() => cs.mapPos(7)).toThrow(RangeError);
    expect(cs.touchesRange(0, 1)).toBe(false);
    expect(cs.touchesRange(2)).toBe(true);
  });

  it('indexed mapPos (many changes) matches the linear scan', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(3), fc.nat(2), fc.nat(3)), { minLength: 9, maxLength: 60 }),
        fc.nat(3),
        (parts, tail) => {
          // Alternate kept gaps (>= 1 so changes don't merge) and changes.
          const specs: ChangeSpec[] = [];
          let pos = 0;
          for (const [gap, del, ins] of parts) {
            pos += gap + 1;
            specs.push({ from: pos, to: pos + del, insert: 'x'.repeat(ins) });
            pos += del;
          }
          const len = pos + tail;
          const cs = ChangeSet.of(specs, len);
          for (let p = 0; p <= len; p++) {
            expect(cs.mapPos(p, -1)).toBe(linear(cs, p, -1));
            expect(cs.mapPos(p, 1)).toBe(linear(cs, p, 1));
          }
          expect(() => cs.mapPos(len + 1)).toThrow(RangeError);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('builder matches ChangeSet.of', () => {
    const b = new ChangeSetBuilder();
    const built = b.add(1, 2, 'x').add(4, 4, 'yy').finish(6);
    const of = ChangeSet.of([{ from: 1, to: 2, insert: 'x' }, { from: 4, insert: 'yy' }], 6);
    expect(built.sections).toEqual(of.sections);
    expect(b.add(0, 0, 'z').finish(1).newLength).toBe(2);
    expect(() => new ChangeSetBuilder().add(3, 3, '').add(1, 1, '')).toThrow(RangeError);
  });

  it('obeys apply, invert and compose laws', () => {
    fc.assert(
      fc.property(docAndChanges, ([doc, a, b]) => {
        const d0 = TextBuffer.of(doc);
        const csA = ChangeSet.of(a, d0.length);
        const d1 = csA.apply(d0);
        expect(d1.toString()).toBe(applyNaive(doc, a));
        // invert
        expect(csA.invert(d0).apply(d1).toString()).toBe(doc);
        // compose
        const csB = ChangeSet.of(b, d1.length);
        const d2 = csB.apply(d1);
        const ab = csA.compose(csB);
        expect(ab.length).toBe(doc.length);
        expect(ab.apply(d0).toString()).toBe(d2.toString());
        // undo of a composition restores the original
        expect(ab.invert(d0).apply(d2).toString()).toBe(doc);
        // composition with the inverse is empty in effect
        expect(csA.compose(csA.invert(d0)).apply(d0).toString()).toBe(doc);
        // Mapping through a composition equals mapping through both for positions outside every
        // change. Inside or at the edge of a change, composing merges adjacent deletes and inserts into
        // one replacement, which can't keep both biases (CM6 behaves the same).
        for (let p = 0; p <= doc.length; p++) {
          if (csA.touchesRange(p) || ab.touchesRange(p)) continue;
          for (const assoc of [-1, 1]) {
            expect(ab.mapPos(p, assoc)).toBe(csB.mapPos(csA.mapPos(p, assoc), assoc));
          }
        }
      }),
      { numRuns: 400 },
    );
  });
});
