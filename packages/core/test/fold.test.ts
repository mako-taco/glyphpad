import { describe, expect, it } from 'vitest';
import { foldAll, foldCode, foldedRanges, foldIndent, folding, foldService, toggleFold, unfoldAll, unfoldCode } from '../src/fold.js';
import { EditorState, type Extension, hiddenLines, SelectionSet, type StateCommand, type Transaction, type TransactionSpec } from '../src/index.js';

const DOC = ['function f(a) {', '  if (a) {', '    return 1;', '', '  }', '  return 2;', '}', 'f(1);'].join('\n');

function target(doc: string, head: number, extensions: Extension = folding()) {
  const v = {
    state: EditorState.create({ doc, selection: SelectionSet.cursor(head), extensions }),
    dispatch(tr: Transaction | TransactionSpec) {
      v.state = ('state' in tr ? (tr as Transaction) : v.state.update(tr as TransactionSpec)).state;
    },
  };
  return v;
}

function run(v: ReturnType<typeof target>, cmd: StateCommand): boolean {
  // oxlint-disable-next-line typescript/no-explicit-any -- commands only read `state` and call `dispatch`
  return cmd(v as any);
}

const hidden = (s: EditorState) => s.facet(hiddenLines).flat();

describe('fold', () => {
  it('finds indentation ranges, with blank lines inside', () => {
    const s = EditorState.create({ doc: DOC });
    expect(foldIndent(s, 0)).toEqual({ from: s.doc.lineEnd(0), to: s.doc.lineEnd(5) });
    expect(foldIndent(s, 1)).toEqual({ from: s.doc.lineEnd(1), to: s.doc.lineEnd(2) });
    expect(foldIndent(s, 2)).toBeNull();
    expect(foldIndent(s, 7)).toBeNull();
  });

  it('folds the innermost block, moves a cursor inside to the header, and hides its lines', () => {
    const v = target(DOC, DOC.indexOf('return 1'));
    expect(run(v, foldCode)).toBe(true);
    expect(hidden(v.state)).toEqual([2, 2]);
    expect(v.state.selection.head(0)).toBe(v.state.doc.lineEnd(1));
    expect(run(v, toggleFold)).toBe(true);
    expect(foldedRanges(v.state)).toEqual([]);
  });

  it('maps folds through edits and unfolds when a cursor enters', () => {
    const v = target(DOC, 0);
    run(v, foldCode);
    expect(hidden(v.state)).toEqual([1, 5]);
    v.dispatch({ changes: { from: 0, insert: '// x\n' } });
    expect(hidden(v.state)).toEqual([2, 6]);
    v.dispatch({ selection: { anchor: v.state.doc.lineStart(3) + 2 } });
    expect(foldedRanges(v.state)).toEqual([]);
  });

  it('folds all top-level blocks and unfolds all', () => {
    const doc = `${DOC}\nclass A {\n  m() {}\n}`;
    const v = target(doc, doc.length);
    expect(run(v, foldAll)).toBe(true);
    expect(hidden(v.state)).toEqual([1, 5, 9, 9]);
    expect(run(v, unfoldAll)).toBe(true);
    expect(hidden(v.state)).toEqual([]);
    expect(run(v, unfoldCode)).toBe(false);
  });

  it('asks fold services before indentation', () => {
    const v = target(DOC, 0, [folding(), foldService.of((s, line) => (line === 0 ? { from: 3, to: s.doc.lineEnd(1) } : null))]);
    run(v, foldCode);
    expect(hidden(v.state)).toEqual([1, 1]);
  });
});
