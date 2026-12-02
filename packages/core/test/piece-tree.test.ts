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
