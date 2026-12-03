import { describe, expect, it } from 'vitest';
import { closeBrackets, deleteBracketPair, matchBracketAt } from '../src/brackets.js';
import { indentColumns } from '../src/indent-guides.js';
import { EditorState, inputHandler, inputHooks, SelectionSet, type Transaction, type TransactionSpec } from '../src/index.js';

/** A stand-in for the view: what the built-ins' input handlers use of it. */
function fakeView(doc: string, sel: SelectionSet, extensions = closeBrackets()) {
  const v = {
    state: EditorState.create({ doc, selection: sel, extensions }),
    dispatch(tr: Transaction | TransactionSpec) {
      v.state = ('state' in tr ? (tr as Transaction) : v.state.update(tr as TransactionSpec)).state;
    },
  };
  return v;
}

function type(v: ReturnType<typeof fakeView>, text: string): boolean {
  const hs = v.state.facet(inputHandler);
  const sel = v.state.selection;
  // oxlint-disable-next-line typescript/no-explicit-any -- the handlers only read `state` and call `dispatch`
  return hs.some((h) => h(v as any, sel.from(sel.main), sel.to(sel.main), text));
}

function show(v: ReturnType<typeof fakeView>): string {
  const doc = v.state.sliceDoc();
  const sel = v.state.selection;
  let out = '';
  let last = 0;
  for (let i = 0; i < sel.count; i++) {
    out += doc.slice(last, sel.from(i)) + (sel.isEmpty(i) ? '|' : `[${doc.slice(sel.from(i), sel.to(i))}]`);
    last = sel.to(i);
  }
  return out + doc.slice(last);
}

describe('bracket matching', () => {
  const codes = new Int32Array([...'()[]{}'].map((c) => c.charCodeAt(0)));
  const doc = EditorState.create({ doc: 'f(a[1], (b)) {x}' }).doc;
  it('finds partners in both directions, skipping nested pairs', () => {
    expect(matchBracketAt(doc, 1, codes, 0, 100)).toBe(11);
    expect(matchBracketAt(doc, 11, codes, 1, 100)).toBe(1);
    expect(matchBracketAt(doc, 3, codes, 2, 100)).toBe(5);
    expect(matchBracketAt(doc, 8, codes, 0, 100)).toBe(10);
    expect(matchBracketAt(doc, 13, codes, 4, 100)).toBe(15);
  });
  it('gives up after maxScan characters or at the document edge', () => {
    expect(matchBracketAt(doc, 1, codes, 0, 5)).toBe(-1);
    const open = EditorState.create({ doc: '(()' }).doc;
    expect(matchBracketAt(open, 0, codes, 0, 100)).toBe(-1);
    expect(matchBracketAt(open, 2, codes, 1, 100)).toBe(1);
  });
});

describe('closeBrackets', () => {
  it('closes before whitespace, closers and the line end, but not before a word', () => {
    let v = fakeView('a b', SelectionSet.cursor(1));
    expect(type(v, '(')).toBe(true);
    expect(show(v)).toBe('a(|) b');
    v = fakeView('ab', SelectionSet.cursor(1));
    type(v, '(');
    expect(show(v)).toBe('a(|b');
  });
  it('types over the closing character', () => {
    const v = fakeView('', SelectionSet.cursor(0));
    type(v, '[');
    expect(type(v, ']')).toBe(true);
    expect(show(v)).toBe('[]|');
    expect(type(v, ']')).toBe(false);
  });
  it('treats a quote after a word character as an apostrophe', () => {
    const v = fakeView("don ", SelectionSet.cursor(3));
    type(v, "'");
    expect(show(v)).toBe("don'| ");
    const q = fakeView('x = ', SelectionSet.cursor(4));
    type(q, '"');
    expect(show(q)).toBe('x = "|"');
    type(q, '"');
    expect(show(q)).toBe('x = ""|');
  });
  it('wraps selections and works at every cursor', () => {
    let v = fakeView('ab cd', SelectionSet.fromRanges([{ anchor: 0, head: 2 }, { anchor: 3, head: 5 }]));
    type(v, '{');
    expect(show(v)).toBe('{[ab]} {[cd]}');
    v = fakeView('x\ny', SelectionSet.fromRanges([{ anchor: 1, head: 1 }, { anchor: 3, head: 3 }]));
    type(v, '(');
    expect(show(v)).toBe('x(|)\ny(|)');
    expect(type(v, ')')).toBe(true);
    expect(show(v)).toBe('x()|\ny()|');
  });
  it('is one undo step and leaves other text to the core', () => {
    const v = fakeView('', SelectionSet.cursor(0));
    expect(type(v, 'a')).toBe(false);
    expect(type(v, 'ab')).toBe(false);
  });
});

describe('deleteBracketPair', () => {
  it('deletes an empty pair at every cursor', () => {
    const v = fakeView('() []', SelectionSet.fromRanges([{ anchor: 1, head: 1 }, { anchor: 4, head: 4 }]));
    expect(deleteBracketPair(v)).toBe(true);
    expect(show(v)).toBe('| |');
  });
  it('falls through unless every cursor is inside a pair', () => {
    const v = fakeView('() x', SelectionSet.fromRanges([{ anchor: 1, head: 1 }, { anchor: 4, head: 4 }]));
    expect(deleteBracketPair(v)).toBe(false);
    expect(deleteBracketPair(fakeView('(a)', SelectionSet.cursor(2)))).toBe(false);
  });
  it('runs on Backspace through a beforeinput hook', () => {
    const v = fakeView('f()', SelectionSet.cursor(2));
    const hooks = v.state.facet(inputHooks);
    // oxlint-disable-next-line typescript/no-explicit-any -- see fakeView
    expect(hooks.some((h) => h.beforeinput?.({} as InputEvent, 'deleteContentBackward', v as any))).toBe(true);
    expect(show(v)).toBe('f|');
  });
});

describe('indent guides', () => {
  it('measures indents in columns, with tabs to the next stop', () => {
    const doc = EditorState.create({ doc: '  a\n\tb\n \tc\n\n   \nx' }).doc;
    expect(indentColumns(doc, 0, 4)).toBe(2);
    expect(indentColumns(doc, 1, 4)).toBe(4);
    expect(indentColumns(doc, 2, 4)).toBe(4);
    expect(indentColumns(doc, 3, 4)).toBe(-1);
    expect(indentColumns(doc, 4, 4)).toBe(-1);
    expect(indentColumns(doc, 5, 4)).toBe(0);
  });
});
