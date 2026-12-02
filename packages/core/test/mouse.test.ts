import { describe, expect, it } from 'vitest';
import {
  addCursorsToLineEnds,
  boxSelectDown,
  boxSelection,
  boxSelectLeft,
  boxSelectRight,
  boxSelectUp,
  classRunAt,
  EditorState,
  extendByUnit,
  selectNextOccurrence,
  skipOccurrence,
} from '../src/index.js';
import { format, fx, parse, run } from './fixture.js';

const ranges = (s: EditorState): number[][] => s.selection.ranges.map((r) => [r.anchor, r.head]);

describe('box selection', () => {
  it('makes one range per line over the column span, clamped to each line', () => {
    const s = EditorState.create({ doc: 'abcd\nxy\nabcdef' });
    const sel = boxSelection(s, 0, 1, 2, 3);
    expect(sel.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [1, 3],
      [6, 7],
      [9, 11],
    ]);
    expect(sel.main).toBe(2);
    // Dragging leftwards puts the heads on the left; the main range is on the head line.
    const back = boxSelection(s, 2, 3, 0, 1);
    expect(back.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [3, 1],
      [7, 6],
      [11, 9],
    ]);
    expect(back.main).toBe(0);
  });

  it('gives lines shorter than the start column an empty cursor at their end', () => {
    const s = EditorState.create({ doc: 'abcdef\nab\nabcdef' });
    expect(boxSelection(s, 0, 4, 2, 6).ranges.map((r) => [r.anchor, r.head])).toEqual([
      [4, 6],
      [9, 9],
      [14, 16],
    ]);
  });

  it('includes a wide character that straddles an edge whole, and expands tabs', () => {
    const s = EditorState.create({ doc: 'a中b\nabcd' });
    expect(boxSelection(s, 0, 2, 1, 3).ranges.map((r) => [r.anchor, r.head])).toEqual([
      [1, 2],
      [6, 7],
    ]);
    expect(boxSelection(s, 0, 0, 0, 2).ranges.map((r) => [r.anchor, r.head])).toEqual([[0, 2]]);
    const t = EditorState.create({ doc: '\tx\nabcdefgh', extensions: EditorState.tabSize.of(4) });
    expect(boxSelection(t, 0, 4, 1, 5).ranges.map((r) => [r.anchor, r.head])).toEqual([
      [1, 2],
      [7, 8],
    ]);
  });

  it('grows from the keyboard and keeps the box across commands', () => {
    let s = parse('ab|c\nabc\nabc');
    s = run(boxSelectDown, s).state;
    s = run(boxSelectDown, s).state;
    expect(format(s)).toBe('ab|c\nab|c\nab|c');
    s = run(boxSelectRight, s).state;
    expect(ranges(s)).toEqual([
      [2, 3],
      [6, 7],
      [10, 11],
    ]);
    // Past the line end the column keeps counting, so moving back returns to the same box.
    s = run(boxSelectRight, s).state;
    s = run(boxSelectLeft, s).state;
    expect(ranges(s)).toEqual([
      [2, 3],
      [6, 7],
      [10, 11],
    ]);
    s = run(boxSelectUp, s).state;
    expect(ranges(s)).toEqual([
      [2, 3],
      [6, 7],
    ]);
    fx(boxSelectUp, 'a|b', null);
    fx(boxSelectLeft, '|ab', null);
  });
});

describe('multi-cursor commands', () => {
  it('skipOccurrence moves the main range to the next match', () => {
    const s1 = run(selectNextOccurrence, parse('foo b|ar foo bar barn bar')).state;
    const s2 = run(selectNextOccurrence, s1).state;
    expect(format(run(skipOccurrence, s2).state)).toBe('foo ^bar| foo bar barn ^bar|');
    fx(skipOccurrence, 'one ^two| three', null);
    expect(format(run(skipOccurrence, parse('a|b x ab')).state)).toBe('ab x ^ab|');
  });

  it('addCursorsToLineEnds puts a cursor at the end of every touched line', () => {
    fx(addCursorsToLineEnds, '^ab\ncd\ne|f', 'ab|\ncd|\nef|');
    fx(addCursorsToLineEnds, '^ab\n|cd', 'ab|\ncd');
    fx(addCursorsToLineEnds, 'a^b|\nc|d', 'ab|\nc|d');
    fx(addCursorsToLineEnds, 'a|b', null);
  });
});

describe('pointer selection units', () => {
  it('classRunAt picks the word, else the run of one character class', () => {
    const doc = EditorState.create({ doc: 'foo  bar.baz\n\nx' }).doc;
    const out = new Int32Array(2);
    const at = (p: number) => (classRunAt(doc, p, '', out), [out[0], out[1]]);
    expect(at(1)).toEqual([0, 3]);
    expect(at(4)).toEqual([3, 5]);
    expect(at(8)).toEqual([5, 8]);
    expect(at(9)).toEqual([9, 12]);
    expect(at(13)).toEqual([13, 13]);
  });

  it('extendByUnit extends by words and by whole lines in both directions', () => {
    const s = EditorState.create({ doc: 'foo  bar.baz' });
    const out = new Int32Array(2);
    extendByUnit(s, 2, 5, 8, 1, out);
    expect([...out]).toEqual([8, 0]);
    extendByUnit(s, 2, 5, 8, 10, out);
    expect([...out]).toEqual([5, 12]);
    extendByUnit(s, 2, 5, 8, 6, out);
    expect([...out]).toEqual([5, 8]);
    const l = EditorState.create({ doc: 'a\nb\nc' });
    extendByUnit(l, 3, 2, 4, 0, out);
    expect([...out]).toEqual([4, 0]);
    extendByUnit(l, 3, 2, 4, 4, out);
    expect([...out]).toEqual([2, 5]);
  });
});
