import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CHUNK_SIZE, TextBuffer } from '../src/index.js';

/** Naive reference model: line starts of a string. */
function lineStarts(s: string): number[] {
  const out = [0];
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}

function checkAgainst(buf: TextBuffer, model: string): void {
  buf.checkInvariants();
  expect(buf.length).toBe(model.length);
  expect(buf.toString()).toBe(model);
  const starts = lineStarts(model);
  expect(buf.lineCount).toBe(starts.length);
  for (let n = 0; n < starts.length; n++) {
    expect(buf.lineStart(n)).toBe(starts[n]);
    const end = n + 1 < starts.length ? starts[n + 1]! - 1 : model.length;
    expect(buf.lineEnd(n)).toBe(end);
  }
  for (let off = 0; off <= model.length; off++) {
    let line = 0;
    while (line + 1 < starts.length && starts[line + 1]! <= off) line++;
    expect(buf.lineNumberAt(off)).toBe(line);
    if (off < model.length) expect(buf.charCodeAt(off)).toBe(model.charCodeAt(off));
  }
}

const textArb = fc.string({ unit: fc.constantFrom('a', 'b', '\n', 'é', '😀', ' '), maxLength: 12 });

describe('TextBuffer (piece tree)', () => {
  it('handles empty documents', () => {
    const b = TextBuffer.of('');
    expect(b.length).toBe(0);
    expect(b.lineCount).toBe(1);
    expect(b.lineStart(0)).toBe(0);
    expect(b.lineEnd(0)).toBe(0);
    expect(b.lineNumberAt(0)).toBe(0);
    expect(b.sliceString(0, 0)).toBe('');
  });

  it('answers line queries', () => {
    const b = TextBuffer.of('ab\ncd\n\nefg');
    checkAgainst(b, 'ab\ncd\n\nefg');
    expect(b.line(1)).toEqual({ number: 1, from: 3, to: 5, text: 'cd' });
    expect(b.lineAt(7).number).toBe(3);
    expect(b.lineLength(3)).toBe(3);
    expect(() => b.lineStart(4)).toThrow(RangeError);
    expect(() => b.lineNumberAt(11)).toThrow(RangeError);
  });

  it('normalizes line endings and remembers the original style', () => {
    const b = TextBuffer.of('a\r\nb\r\nc');
    expect(b.toString()).toBe('a\nb\nc');
    expect(b.eol).toBe('\r\n');
    expect(b.serialize()).toBe('a\r\nb\r\nc');
    expect(TextBuffer.of('a\rb').toString()).toBe('a\nb');
    expect(b.replace(1, 1, 'x\r\ny').toString()).toBe('ax\ny\nb\nc');
  });

  it('is persistent: old versions are unchanged after edits', () => {
    const v0 = TextBuffer.of('hello\nworld');
    const v1 = v0.replace(5, 5, ', there');
    const v2 = v1.replace(0, 1, 'J');
    const v1b = v1.replace(v1.length, v1.length, '!');
    expect(v0.toString()).toBe('hello\nworld');
    expect(v1.toString()).toBe('hello, there\nworld');
    expect(v2.toString()).toBe('Jello, there\nworld');
    expect(v1b.toString()).toBe('hello, there\nworld!');
  });

  it('extends one piece while typing sequentially', () => {
    let b = TextBuffer.of('start\n');
    for (let i = 0; i < 500; i++) b = b.replace(b.length, b.length, i % 10 === 9 ? '\n' : 'x');
    expect(b.pieceCount).toBe(2);
    b.checkInvariants();
    expect(b.lineCount).toBe(52);
  });

  it('shrinks one piece for deletions at its start or end (backspace / forward delete)', () => {
    let model = 'a\nbc\nd\nef';
    let b = TextBuffer.of(model).replace(4, 4, 'X\nY\nZ');
    model = 'a\nbcX\nY\nZ\nd\nef';
    const pieces = b.pieceCount;
    for (const [from, to] of [
      [8, 9],
      [6, 8],
      [4, 5],
      [0, 2],
      [b.length - 3, b.length - 2],
    ] as const) {
      const len = model.length;
      const f = Math.min(from, len - 1);
      const t = Math.min(to, len);
      b = b.replace(f, t, '');
      model = model.slice(0, f) + model.slice(t);
      checkAgainst(b, model);
    }
    expect(b.pieceCount).toBeLessThanOrEqual(pieces);
  });

  it('handles documents and inserts larger than one chunk', () => {
    const big = 'line\n'.repeat((CHUNK_SIZE * 3) / 5 + 7);
    const b = TextBuffer.of(big);
    expect(b.lineCount).toBe(big.length / 5 + 1);
    expect(b.lineStart(20000)).toBe(100000);
    const ins = 'z\n'.repeat(CHUNK_SIZE);
    const c = b.replace(10, 10, ins);
    c.checkInvariants();
    expect(c.length).toBe(big.length + ins.length);
    expect(c.sliceString(8, 14)).toBe('e\nz\nz\n');
    expect(c.lineNumberAt(10 + ins.length)).toBe(2 + CHUNK_SIZE);
  });

  it('visits chunks without building strings', () => {
    const b = TextBuffer.of('abc').replace(1, 1, 'XY').replace(5, 5, '\n');
    let seen = '';
    b.forEachChunk(1, 5, (text, start, end) => {
      for (let i = start; i < end; i++) seen += text[i];
    });
    expect(seen).toBe('XYbc');
    expect([...b.iterRange(0, 6)].join('')).toBe('aXYbc\n');
  });

  it('matches a string model under random edits', () => {
    fc.assert(
      fc.property(
        textArb,
        fc.array(fc.tuple(fc.nat(), fc.nat(), textArb), { maxLength: 40 }),
        (initial, edits) => {
          let buf = TextBuffer.of(initial);
          let model = initial;
          const versions: [TextBuffer, string][] = [];
          for (const [a, b, text] of edits) {
            const from = a % (model.length + 1);
            const to = from + (b % (model.length - from + 1));
            buf = buf.replace(from, to, text);
            model = model.slice(0, from) + text + model.slice(to);
            versions.push([buf, model]);
          }
          checkAgainst(buf, model);
          for (const [v, m] of versions) expect(v.toString()).toBe(m);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('TextBuffer.replaceRanges', () => {
  it('matches string splicing for many ranges (bulk path)', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('a', 'b', '\n', '\r\n', 'é'), minLength: 0, maxLength: 400 }),
        fc.array(fc.tuple(fc.nat(6), fc.nat(3), fc.string({ unit: fc.constantFrom('x', '\n', 'yz'), maxLength: 4 })), {
          minLength: 32,
          maxLength: 120,
        }),
        fc.boolean(),
        (base, parts, edited) => {
          let doc = TextBuffer.of(base);
          // Fragment the tree first so the bulk path slices real pieces.
          if (edited && doc.length > 4) doc = doc.replace(1, 2, 'Q').replace(doc.length - 2, doc.length - 1, 'R\nS');
          const text = doc.toString();
          const ranges: number[] = [];
          const texts: string[] = [];
          let pos = 0;
          for (const [gap, del, ins] of parts) {
            const from = Math.min(pos + gap, text.length);
            const to = Math.min(from + del, text.length);
            ranges.push(from, to);
            texts.push(ins);
            pos = to;
          }
          let expected = text;
          for (let i = texts.length - 1; i >= 0; i--) {
            expected = expected.slice(0, ranges[i * 2]) + texts[i] + expected.slice(ranges[i * 2 + 1]);
          }
          const next = doc.replaceRanges(ranges, texts);
          expect(next.toString()).toBe(expected);
          next.checkInvariants();
          expect(doc.toString()).toBe(text);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('applies 10k single-character inserts in one pass', () => {
    const n = 10_000;
    const doc = TextBuffer.of('abcdefghi\n'.repeat(n));
    const ranges = new Float64Array(n * 2);
    const texts: string[] = [];
    for (let i = 0; i < n; i++) {
      ranges[i * 2] = ranges[i * 2 + 1] = i * 10 + 3;
      texts.push('x');
    }
    const next = doc.replaceRanges(ranges, texts);
    expect(next.length).toBe(doc.length + n);
    expect(next.lineCount).toBe(n + 1);
    expect(next.sliceString(0, 11)).toBe('abcxdefghi\n');
    next.checkInvariants();
  });
});
