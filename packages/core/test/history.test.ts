import { describe, expect, it } from 'vitest';
import {
  EditorState,
  history,
  insertText,
  redo,
  redoDepth,
  redoSelection,
  SelectionBuilder,
  Transaction,
  undo,
  undoDepth,
  undoSelection,
  undoSelectionDepth,
  type StateCommand,
  type TransactionSpec,
} from '../src/index.js';
import { format, parse } from './fixture.js';

/** A headless editor: state plus a test clock. */
class Editor {
  time = 1000;
  constructor(public state: EditorState) {}
  static of(doc: string, config = {}): Editor {
    return new Editor(parse(doc, history(config)));
  }
  dispatch = (tr: Transaction) => {
    this.state = tr.state;
  };
  run(cmd: StateCommand, advance = 10): boolean {
    this.time += advance;
    const time = this.time;
    // Commands don't take a clock; stamp their transactions with the test clock.
    return cmd({ state: this.state, dispatch: (tr) => this.dispatch(this.state.update({ ...specOf(tr), time })) });
  }
  apply(spec: TransactionSpec, advance = 10): void {
    this.time += advance;
    this.state = this.state.update({ ...spec, time: this.time }).state;
  }
  type(text: string, advance = 10): void {
    for (const ch of text) {
      this.time += advance;
      const time = this.time;
      insertText({ state: this.state, dispatch: (tr) => this.dispatch(this.state.update({ ...specOf(tr), time })) }, { text: ch });
    }
  }
  get text(): string {
    return format(this.state);
  }
}

function specOf(tr: Transaction): TransactionSpec {
  return { changes: tr.changes, selection: tr.selection, effects: tr.effects, annotations: tr.annotations, scrollIntoView: tr.scrollIntoView };
}

describe('history', () => {
  it('groups consecutive typing into one undo step and restores the selection', () => {
    const ed = Editor.of('|');
    ed.type('hello');
    expect(ed.text).toBe('hello|');
    expect(undoDepth(ed.state)).toBe(1);
    expect(ed.run(undo)).toBe(true);
    expect(ed.text).toBe('|');
    expect(redoDepth(ed.state)).toBe(1);
    expect(ed.run(redo)).toBe(true);
    expect(ed.text).toBe('hello|');
    expect(ed.run(redo)).toBe(false);
  });

  it('splits groups after the group delay', () => {
    const ed = Editor.of('|');
    ed.type('ab');
    ed.time += 600;
    ed.type('cd');
    expect(undoDepth(ed.state)).toBe(2);
    ed.run(undo);
    expect(ed.text).toBe('ab|');
  });

  it('honours a custom group delay', () => {
    const ed = Editor.of('|', { groupDelay: 5 });
    ed.type('ab', 10);
    expect(undoDepth(ed.state)).toBe(2);
  });

  it('splits on non-adjacent edits and on a different userEvent type', () => {
    const ed = Editor.of('abc def|');
    ed.type('x');
    ed.apply({ changes: { from: 0, insert: 'y' }, userEvent: 'input.type' });
    expect(undoDepth(ed.state)).toBe(2);
    ed.apply({ changes: { from: 1, to: 2 }, userEvent: 'delete.backward' });
    expect(undoDepth(ed.state)).toBe(3);
  });

  it('merges deletes, never merges commands or unlabelled transactions', () => {
    const ed = Editor.of('abcdef|');
    ed.apply({ changes: { from: 5, to: 6 }, userEvent: 'delete.backward' });
    ed.apply({ changes: { from: 4, to: 5 }, userEvent: 'delete.backward' });
    expect(undoDepth(ed.state)).toBe(1);
    ed.apply({ changes: { from: 3, to: 4 }, userEvent: 'command.editor.deleteLine' });
    ed.apply({ changes: { from: 2, to: 3 }, userEvent: 'command.editor.deleteLine' });
    expect(undoDepth(ed.state)).toBe(3);
    ed.apply({ changes: { from: 0, insert: 'q' } });
    ed.apply({ changes: { from: 1, insert: 'q' } });
    expect(undoDepth(ed.state)).toBe(5);
  });

  it('isolateHistory forces boundaries before and after', () => {
    const ed = Editor.of('|');
    ed.type('a');
    ed.apply({ changes: { from: 1, insert: 'b' }, selection: { anchor: 2 }, userEvent: 'input.type', annotations: Transaction.isolateHistory.of(true) });
    ed.type('c');
    expect(undoDepth(ed.state)).toBe(3);
  });

  it('a multi-cursor edit is one group, and undo restores every cursor', () => {
    const ed = Editor.of('a|\nb|\nc|');
    ed.type('xy');
    expect(ed.text).toBe('axy|\nbxy|\ncxy|');
    expect(undoDepth(ed.state)).toBe(1);
    ed.run(undo);
    expect(ed.text).toBe('a|\nb|\nc|');
    ed.run(redo);
    expect(ed.text).toBe('axy|\nbxy|\ncxy|');
  });

  it('a new edit clears the redo stack; a selection change seals the group', () => {
    const ed = Editor.of('|');
    ed.type('ab');
    ed.run(undo);
    ed.type('c');
    expect(redoDepth(ed.state)).toBe(0);
    ed.apply({ selection: { anchor: 0 } });
    ed.apply({ selection: { anchor: 1 } });
    ed.type('d');
    expect(undoDepth(ed.state)).toBe(2);
  });

  it('keeps at most `depth` groups', () => {
    const ed = Editor.of('|', { depth: 3 });
    for (let i = 0; i < 6; i++) ed.apply({ changes: { from: 0, insert: String(i) }, userEvent: 'command.x' });
    expect(undoDepth(ed.state)).toBe(3);
    while (ed.run(undo));
    expect(ed.state.sliceDoc()).toBe('210');
  });

  it('trims lazily past the depth without losing the newest groups', () => {
    const ed = Editor.of('|', { depth: 3 });
    for (let i = 0; i < 100; i++) ed.apply({ changes: { from: 0, insert: String(i % 10) }, userEvent: 'command.x' });
    expect(undoDepth(ed.state)).toBe(3);
    const before = ed.state.sliceDoc();
    while (ed.run(undo));
    expect(ed.state.sliceDoc()).toBe(before.slice(3));
    expect(redoDepth(ed.state)).toBe(3);
    while (ed.run(redo));
    expect(ed.state.sliceDoc()).toBe(before);
  });

  it('drops groups after a change outside history', () => {
    const ed = Editor.of('|');
    ed.type('ab');
    ed.apply({ changes: { from: 0, insert: 'z' }, annotations: Transaction.addToHistory.of(false) });
    expect(undoDepth(ed.state)).toBe(0);
    expect(ed.run(undo)).toBe(false);
  });

  it('undo is unavailable without the extension or in a read-only state', () => {
    const plain = EditorState.create({ doc: 'a' });
    expect(undo({ state: plain, dispatch: () => {} })).toBe(false);
    const ed = new Editor(EditorState.create({ doc: '', extensions: [history(), EditorState.readOnly.of(true)] }));
    expect(ed.run(undo)).toBe(false);
  });

  it('undo then redo restores the exact documents across many groups', () => {
    const ed = Editor.of('|');
    const docs: string[] = [ed.state.sliceDoc()];
    for (let i = 0; i < 20; i++) {
      ed.time += 1000;
      ed.type(`w${i} `);
      docs.push(ed.state.sliceDoc());
    }
    for (let i = docs.length - 2; i >= 0; i--) {
      ed.run(undo);
      expect(ed.state.sliceDoc()).toBe(docs[i]);
    }
    for (let i = 1; i < docs.length; i++) {
      ed.run(redo);
      expect(ed.state.sliceDoc()).toBe(docs[i]);
    }
  });
});

describe('selection history', () => {
  it('undoSelection/redoSelection walk selection changes', () => {
    const ed = Editor.of('|abc def');
    ed.apply({ selection: { anchor: 3 } });
    ed.apply({ selection: { anchor: 4, head: 7 } });
    expect(undoSelectionDepth(ed.state)).toBe(2);
    ed.run(undoSelection);
    expect(ed.text).toBe('abc| def');
    ed.run(undoSelection);
    expect(ed.text).toBe('|abc def');
    expect(ed.run(undoSelection)).toBe(false);
    ed.run(redoSelection);
    ed.run(redoSelection);
    expect(ed.text).toBe('abc ^def|');
  });

  it('maps stored selections through later edits', () => {
    const ed = Editor.of('abc |def');
    ed.apply({ selection: new SelectionBuilder().add(5).add(7).finish() });
    ed.apply({ changes: { from: 0, insert: '>>' }, userEvent: 'input.type' });
    ed.run(undoSelection);
    expect(ed.text).toBe('>>abc |def');
  });

  it('does not change the document undo stack', () => {
    const ed = Editor.of('|');
    ed.type('ab');
    ed.apply({ selection: { anchor: 0 } });
    ed.run(undoSelection);
    expect(undoDepth(ed.state)).toBe(1);
    expect(ed.text).toBe('ab|');
  });
});
