import { parser as jsParser } from '@lezer/javascript';
import { describe, expect, it } from 'vitest';
import { EditorState, getCommand, insertNewlineAndIndent, SelectionSet, type Transaction } from '../src/index.js';
import { ensureSyntaxTree, expandSelection, lezer, lezerIndentation, shrinkSelection } from '../src/lang-lezer.js';

const js = lezer({ parser: jsParser });

function make(doc: string, anchor: number, head = anchor): { state: EditorState } {
  const state = EditorState.create({ doc, selection: SelectionSet.range(anchor, head), extensions: js });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return { state };
}

function run(t: { state: EditorState }, cmd: (target: { state: EditorState; dispatch: (tr: Transaction) => void }) => boolean): boolean {
  return cmd({ state: t.state, dispatch: (tr) => void (t.state = tr.state) });
}

const selected = (t: { state: EditorState }): string => t.state.sliceDoc(t.state.selection.from(0), t.state.selection.to(0));

describe('expandSelection / shrinkSelection', () => {
  it('grows through name, call arguments inside the parens, the call, the statement and the block', () => {
    const doc = 'function f() {\n  return g(alpha, beta);\n}\n';
    const t = make(doc, doc.indexOf('alpha') + 2);
    const steps: string[] = [];
    for (let i = 0; i < 12 && run(t, expandSelection); i++) steps.push(selected(t));
    expect(steps.slice(0, 5)).toEqual(['alpha', 'alpha, beta', '(alpha, beta)', 'g(alpha, beta)', 'return g(alpha, beta);']);
    expect(steps).toContain('{\n  return g(alpha, beta);\n}');
    // Shrink walks back exactly.
    for (let i = steps.length - 2; i >= 0; i--) {
      expect(run(t, shrinkSelection)).toBe(true);
      expect(selected(t)).toBe(steps[i]);
    }
    expect(run(t, shrinkSelection)).toBe(true);
    expect(t.state.selection.isEmpty(0)).toBe(true);
    expect(run(t, shrinkSelection)).toBe(false);
  });

  it('forgets the history when the selection changes otherwise', () => {
    const t = make('let a = [1, 2];', 9);
    run(t, expandSelection);
    t.state = t.state.update({ selection: { anchor: 0 } }).state;
    expect(run(t, shrinkSelection)).toBe(false);
  });

  it('registers editor.expandSelection and editor.shrinkSelection', () => {
    const t = make('x', 0);
    expect(getCommand(t.state, 'editor.expandSelection')).toBeDefined();
    expect(getCommand(t.state, 'editor.shrinkSelection')).toBeDefined();
  });
});

describe('tree-based indentation', () => {
  it('indents inside blocks, arrays and calls relative to the opening line (unit: four spaces)', () => {
    const doc = 'if (x) {\n  call(a,\n';
    const s = make(doc, doc.length).state;
    expect(lezerIndentation(s, doc.indexOf('{') + 1, true)).toBe(4);
    expect(lezerIndentation(s, doc.length, true)).toBe(6);
  });

  it('puts a closing bracket at the opening line\'s indentation', () => {
    const doc = '  const o = {\n    a: 1,\n  };';
    const s = make(doc, 0).state;
    expect(lezerIndentation(s, doc.indexOf('}'), false)).toBe(2);
    expect(lezerIndentation(s, doc.indexOf('a:'), false)).toBe(6);
  });

  it('defers inside strings and at the top level', () => {
    const doc = 'const s = `a\nb`;\nlet y = 1;';
    const s = make(doc, 0).state;
    expect(lezerIndentation(s, doc.indexOf('b`'), false)).toBeNull();
    expect(lezerIndentation(s, doc.length, true)).toBeNull();
  });

  it('drives insertNewlineAndIndent', () => {
    const doc = 'function f() {}';
    const t = make(doc, doc.indexOf('}'));
    run(t, insertNewlineAndIndent);
    expect(t.state.sliceDoc()).toBe('function f() {\n    \n}');
    run(t, (x) => getCommand(x.state, 'editor.insertText')!.run(x, { text: 'if (a) {' }));
    run(t, insertNewlineAndIndent);
    expect(t.state.sliceDoc()).toBe('function f() {\n    if (a) {\n        \n}');
  });
});

describe('tree-based bracket matching', () => {
  it('pairs brackets through the tree and ignores ones in strings and comments', async () => {
    const { lezerBracketMatch } = await import('../src/lang-lezer.js');
    const doc = 'f(a, "(", [1, {b: 2}]) // )';
    const s = make(doc, 0).state;
    const open = doc.indexOf('(');
    const close = doc.indexOf(')', doc.indexOf(']'));
    expect(lezerBracketMatch(s, open)).toBe(close);
    expect(lezerBracketMatch(s, close)).toBe(open);
    expect(lezerBracketMatch(s, doc.indexOf('{'))).toBe(doc.indexOf('}'));
    expect(lezerBracketMatch(s, doc.indexOf('('))).toBe(close);
    expect(lezerBracketMatch(s, doc.indexOf('"(') + 1)).toBe(-2);
    expect(lezerBracketMatch(s, doc.lastIndexOf(')'))).toBe(-2);
  });

  it('reports an unmatched bracket', async () => {
    const { lezerBracketMatch } = await import('../src/lang-lezer.js');
    const doc = 'g(1, 2';
    const s = make(doc, 0).state;
    expect(lezerBracketMatch(s, 1)).toBe(-1);
  });
});
