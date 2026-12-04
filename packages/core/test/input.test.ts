import { describe, expect, it } from 'vitest';
import {
  commands,
  ContextKeys,
  codeId,
  codeName,
  copyLinesPayload,
  copyPayload,
  cutSpec,
  defaultInputIntents,
  diffText,
  EditorState,
  history,
  inputIntents,
  keystroke,
  MOD_CTRL,
  MOD_SHIFT,
  pasteSpec,
  readPayload,
  Transaction,
  undo,
  undoDepth,
  ViewCommandRegistry,
  type EditorView,
} from '../src/index.js';
import { windowEdgeMotion } from '../src/view/input.js';
import { format, parse } from './fixture.js';

function apply(state: EditorState, spec: Parameters<EditorState['update']>[0]): EditorState {
  return state.update(spec).state;
}

describe('diffText', () => {
  it('finds the changed region', () => {
    expect(diffText('abc', 'abXc')).toEqual({ from: 2, toA: 2, toB: 3 });
    expect(diffText('abc', 'ac')).toEqual({ from: 1, toA: 2, toB: 1 });
    expect(diffText('', 'x')).toEqual({ from: 0, toA: 0, toB: 1 });
    expect(diffText('same', 'same')).toEqual({ from: 4, toA: 4, toB: 4 });
  });

  it('prefers the earliest position for repeated characters', () => {
    expect(diffText('aa', 'aaa')).toEqual({ from: 2, toA: 2, toB: 3 });
  });

  it('never splits a surrogate pair', () => {
    // U+1F600 and U+1F601 share the high surrogate.
    const d = diffText('x\u{1F600}y', 'x\u{1F601}y');
    expect(d.from).toBe(1);
    expect(d.toA).toBe(3);
    expect(d.toB).toBe(3);
  });
});

describe('clipboard', () => {
  it('copies ranges joined with newlines', () => {
    const p = copyPayload(parse('^ab| cd ^ef|'));
    expect(p).toEqual({ text: 'ab\nef', ranges: ['ab', 'ef'], lineWise: false });
  });

  it('copies whole lines line-wise when every range is empty', () => {
    const p = copyPayload(parse('o|ne\ntwo\nth|r|ee'));
    expect(p.lineWise).toBe(true);
    expect(p.ranges).toEqual(['one\n', 'three\n']);
    expect(copyLinesPayload(parse('^one|\ntwo')).ranges).toEqual(['one\n']);
  });

  it('cuts ranges, and lines for a line-wise cut', () => {
    const s = parse('^ab| cd');
    expect(format(apply(s, cutSpec(s, copyPayload(s))))).toBe('| cd');
    const l = parse('one\ntw|o\nthree');
    expect(apply(l, cutSpec(l, copyPayload(l))).sliceDoc()).toBe('one\nthree');
    const last = parse('one\ntwo|');
    expect(apply(last, cutSpec(last, copyPayload(last))).sliceDoc()).toBe('one');
    const both = parse('one\nt|wo\nthr|ee');
    expect(apply(both, cutSpec(both, copyPayload(both))).sliceDoc()).toBe('one');
  });

  it('pastes the whole text at every cursor', () => {
    const s = parse('a|b c|d');
    expect(format(apply(s, pasteSpec(s, 'XY', null)!))).toBe('aXY|b cXY|d');
  });

  it('distributes ranges when the counts match', () => {
    const s = parse('|a |b');
    const payload = { text: '1\n2', ranges: ['1', '2'], lineWise: false };
    expect(format(apply(s, pasteSpec(s, '1\n2', payload)!))).toBe('1|a 2|b');
    // Plain text with one line per cursor spreads too.
    expect(format(apply(s, pasteSpec(s, 'x\ny', null)!))).toBe('x|a y|b');
  });

  it('pastes a line-wise copy above the cursor lines', () => {
    const s = parse('one\ntw|o');
    const payload = { text: 'zero\n', ranges: ['zero\n'], lineWise: true };
    expect(format(apply(s, pasteSpec(s, 'zero\n', payload)!))).toBe('one\nzero\ntw|o');
  });

  it('normalizes line breaks and ignores empty text', () => {
    const s = parse('|');
    expect(apply(s, pasteSpec(s, 'a\r\nb\rc', null)!).sliceDoc()).toBe('a\nb\nc');
    expect(pasteSpec(s, '', null)).toBeNull();
  });

  it('reads the private payload only when it matches the text', () => {
    const json = JSON.stringify({ text: 'a\nb', ranges: ['a', 'b'], lineWise: false });
    expect(readPayload(json, 'a\nb')?.ranges).toEqual(['a', 'b']);
    expect(readPayload(json, 'other')).toBeNull();
    expect(readPayload('not json', 'a')).toBeNull();
    expect(readPayload('', 'a')).toBeNull();
  });
});

describe('context keys', () => {
  it('stores typed values and notifies on change', () => {
    const c = new ContextKeys();
    c.declare('count', 'number');
    c.declare('flag', 'boolean');
    c.declare('lang', 'string');
    const seen: string[] = [];
    c.subscribe('flag', (n, v) => seen.push(`${n}=${String(v)}`));
    c.subscribe('*', (n) => seen.push(`*${n}`));
    c.set('count', 3);
    c.set('flag', true);
    c.set('flag', true);
    c.set('lang', 'ts');
    expect(c.get('count')).toBe(3);
    expect(c.get('flag')).toBe(true);
    expect(c.get('lang')).toBe('ts');
    expect(c.get('missing')).toBeUndefined();
    expect(seen).toEqual(['*count', 'flag=true', '*flag', '*lang']);
    expect(c.list().map((k) => k.name)).toEqual(['count', 'flag', 'lang']);
  });

  it('rejects redeclaring a key with another type', () => {
    const c = new ContextKeys();
    c.declare('k', 'number');
    expect(c.declare('k', 'number')).toBe(0);
    expect(() => c.declare('k', 'string')).toThrow(TypeError);
  });

  it('refreshes stale values before reads', () => {
    const c = new ContextKeys();
    c.declare('n', 'number');
    let calls = 0;
    c._refresh = () => {
      calls++;
      c._stale = false;
      c.set('n', 42);
    };
    c._stale = true;
    expect(c.get('n')).toBe(42);
    expect(c.get('n')).toBe(42);
    expect(calls).toBe(1);
  });
});

describe('input intents', () => {
  it('defaults to the native-intent baseline', () => {
    const map = EditorState.create().facet(inputIntents);
    expect(map.get('insertLineBreak')).toBe('editor.insertNewline');
    expect(map.get('historyUndo')).toBe('editor.undo');
    expect(map.size).toBe(Object.keys(defaultInputIntents).length);
  });

  it('remaps and disables single intents, and the whole baseline', () => {
    const s = EditorState.create({ extensions: [inputIntents.of({ historyUndo: 'my.undo', insertParagraph: null })] });
    expect(s.facet(inputIntents).get('historyUndo')).toBe('my.undo');
    expect(s.facet(inputIntents).has('insertParagraph')).toBe(false);
    const off = EditorState.create({ extensions: [inputIntents.of(null)] });
    expect(off.facet(inputIntents).size).toBe(0);
  });
});

describe('keystrokes', () => {
  it('encode the code id and modifiers', () => {
    const z = codeId('KeyZ');
    expect(codeId('KeyZ')).toBe(z);
    expect(codeName(z)).toBe('KeyZ');
    expect(keystroke(z, MOD_CTRL | MOD_SHIFT)).toBe((z << 4) | 5);
  });
});

describe('composition previews', () => {
  it('are ignored by history', () => {
    let s = parse('ab|', history());
    s = apply(s, { changes: { from: 2, insert: 'c' }, userEvent: 'input.type' });
    expect(undoDepth(s)).toBe(1);
    const preview = apply(s, { changes: { from: 3, insert: 'に' }, annotations: Transaction.composition.of(true) });
    const reverted = apply(preview, { changes: { from: 3, to: 4 }, annotations: Transaction.composition.of(true) });
    expect(undoDepth(reverted)).toBe(1);
    let out = reverted;
    undo({ state: out, dispatch: (tr) => (out = tr.state) });
    expect(out.sliceDoc()).toBe('ab');
  });
});

function fakeView(state: EditorState): EditorView {
  const v = { state, dispatch: (tr: Transaction) => (v.state = tr.state) } as unknown as EditorView & { state: EditorState };
  return v;
}

const run = (): boolean => true;

describe('ViewCommandRegistry', () => {
  it('resolves plugin, view and headless commands, and runs by handle', () => {
    const view = fakeView(EditorState.create({ doc: 'abc', extensions: [commands.of([{ id: 'my.cmd', title: 'Mine', category: 'test', run }])] }));
    const reg = new ViewCommandRegistry(view);
    expect(reg.get('my.cmd')?.title).toBe('Mine');
    expect(reg.get('editor.scrollPageDown')?.category).toBe('view');
    expect(reg.get('editor.undo')?.category).toBe('history');
    const ids = reg.list().map((c) => c.id);
    expect(ids).toContain('editor.cancel');
    expect(ids).toContain('editor.selectAll');
    const h = reg.resolve('my.cmd');
    expect(reg.resolve('my.cmd')).toBe(h);
    expect(reg.idOf(h)).toBe('my.cmd');
    expect(reg.exec(h)).toBe(true);
    expect(reg.exec('nope')).toBe(false);
    // View commands need a real view.
    expect(reg.exec('editor.scrollLineDown')).toBe(false);
    expect(reg.exec('editor.selectAll')).toBe(true);
    expect(view.state.selection.to(0)).toBe(3);
  });

  it('notifies when the registered commands change', () => {
    const view = fakeView(EditorState.create());
    const reg = new ViewCommandRegistry(view);
    let changes = 0;
    reg.onChange(() => changes++);
    reg._check();
    expect(changes).toBe(0);
    (view as unknown as { state: EditorState }).state = EditorState.create({
      extensions: [commands.of([{ id: 'x', title: 'X', category: 'test', run: () => true }])],
    });
    reg._check();
    expect(changes).toBe(1);
  });
});

const keyEvent = (name: string, mods: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean } = {}) => ({
  key: name,
  altKey: !!mods.alt,
  ctrlKey: !!mods.ctrl,
  metaKey: !!mods.meta,
  shiftKey: !!mods.shift,
});

describe('window-edge motions', () => {
  it('maps the platform document start/end keys to the document motions', () => {
    expect(windowEdgeMotion(keyEvent('ArrowDown', { meta: true }), true)).toBe('editor.cursorDocEnd');
    expect(windowEdgeMotion(keyEvent('ArrowUp', { meta: true }), true)).toBe('editor.cursorDocStart');
    expect(windowEdgeMotion(keyEvent('ArrowDown', { meta: true, shift: true }), true)).toBe('editor.selectDocEnd');
    expect(windowEdgeMotion(keyEvent('End', { ctrl: true }), false)).toBe('editor.cursorDocEnd');
    expect(windowEdgeMotion(keyEvent('Home', { ctrl: true, shift: true }), false)).toBe('editor.selectDocStart');
  });

  it('maps page keys to the page motions', () => {
    expect(windowEdgeMotion(keyEvent('PageDown'), true)).toBe('editor.cursorPageDown');
    expect(windowEdgeMotion(keyEvent('PageUp', { shift: true }), false)).toBe('editor.selectPageUp');
  });

  it('leaves other keys to the platform', () => {
    expect(windowEdgeMotion(keyEvent('ArrowDown'), true)).toBeNull();
    expect(windowEdgeMotion(keyEvent('ArrowDown', { meta: true }), false)).toBeNull();
    expect(windowEdgeMotion(keyEvent('End', { ctrl: true }), true)).toBeNull();
    expect(windowEdgeMotion(keyEvent('ArrowDown', { meta: true, alt: true }), true)).toBeNull();
    expect(windowEdgeMotion(keyEvent('End'), false)).toBeNull();
  });
});
