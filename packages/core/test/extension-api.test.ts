import { describe, expect, it } from 'vitest';
import { FRAME_GLSL, mapShaderLog } from '../src/gpu/graph.js';
import { lineNumbers } from '../src/gutter.js';
import { AnnotationType, Decoration, EditorState, gutters, RangeCursor, StateEffectType, styles, Transaction, ViewPlugin } from '../src/index.js';
import { viewPlugin } from '../src/view/plugin.js';

describe('transaction filters and extenders (§8.7)', () => {
  it('passes, replaces or cancels transactions', () => {
    const upper = EditorState.transactionFilter.of((tr) => {
      if (!tr.docChanged || tr.annotation(Transaction.userEvent) !== 'input.type') return tr;
      return { changes: { from: 0, to: tr.startState.doc.length, insert: tr.state.sliceDoc().toUpperCase() }, userEvent: 'input.type' };
    });
    const s0 = EditorState.create({ doc: 'ab', extensions: upper });
    const tr = s0.update({ changes: { from: 2, insert: 'c' }, userEvent: 'input.type' });
    expect(tr.state.sliceDoc()).toBe('ABC');
    expect(s0.update({ changes: { from: 2, insert: 'c' } }).state.sliceDoc()).toBe('abc');
    expect(s0.update({ changes: { from: 2, insert: 'c' }, userEvent: 'input.type', filter: false }).state.sliceDoc()).toBe('abc');

    const readOnly = EditorState.create({ doc: 'ab', selection: { anchor: 1 }, extensions: EditorState.transactionFilter.of((t) => (t.docChanged ? null : t)) });
    const cancelled = readOnly.update({ changes: { from: 0, insert: 'x' } });
    expect(cancelled.docChanged).toBe(false);
    expect(cancelled.state.sliceDoc()).toBe('ab');
    expect(cancelled.state.selection.head(0)).toBe(1);
    expect(readOnly.update({ selection: { anchor: 2 } }).state.selection.head(0)).toBe(2);
  });

  it('runs extenders after the filters', () => {
    const seen = AnnotationType.define<string>('seen');
    const bump = StateEffectType.define<number>();
    const order: string[] = [];
    const s0 = EditorState.create({
      doc: 'x',
      extensions: [
        EditorState.transactionExtender.of((tr) => {
          order.push('extend');
          return tr.docChanged ? { annotations: seen.of('yes'), effects: bump.of(1) } : null;
        }),
        EditorState.transactionFilter.of((tr) => {
          order.push('filter');
          return tr;
        }),
      ],
    });
    const tr = s0.update({ changes: { from: 1, insert: 'y' } });
    expect(order).toEqual(['filter', 'extend']);
    expect(tr.annotation(seen)).toBe('yes');
    expect(tr.effects.some((e) => e.is(bump))).toBe(true);
    expect(tr.state.sliceDoc()).toBe('xy');
    expect(s0.update({ selection: { anchor: 0 } }).annotation(seen)).toBeUndefined();
  });
});

describe('extension objects', () => {
  it('flattens `{ extension }` values, as view plugins are', () => {
    const plugin = ViewPlugin.define(() => ({}), { provide: () => gutters.of(lineNumbersSpec()) });
    const state = EditorState.create({ extensions: [plugin, { extension: [plugin] }] });
    expect(state.facet(viewPlugin)).toEqual([plugin]);
    expect(state.facet(gutters)).toHaveLength(1);
  });
});

function lineNumbersSpec() {
  const ext = EditorState.create({ extensions: lineNumbers() }).facet(gutters)[0]!;
  return ext;
}

describe('decorations (§8.4)', () => {
  it('sorts ranges and interns styles once', () => {
    const a = Decoration.mark({ color: '#ff0000' });
    expect(Decoration.mark({ color: '#ff0000' })).toBe(a);
    const line = Decoration.line({ background: '#eeeeee' });
    expect(line).not.toBe(Decoration.mark({ background: '#eeeeee' }));
    expect(styles.fg[a]).toBe(0xff0000ff);
    const set = Decoration.set([
      { from: 10, to: 12, value: a },
      { from: 2, to: 4, value: line },
    ]);
    const cur = new RangeCursor();
    cur.reset(set, 0);
    const got: number[][] = [];
    while (cur.next()) got.push([cur.from, cur.to, cur.valueId]);
    expect(got).toEqual([
      [2, 4, line],
      [10, 12, a],
    ]);
  });
});

describe('lineNumbers (glyphpad/gutter)', () => {
  it('writes right-aligned digits and widens with the line count', () => {
    const spec = lineNumbersSpec();
    const out = new Uint32Array(8);
    const view = { state: EditorState.create({ doc: 'a\n'.repeat(1234) }) } as never;
    expect(spec.lineText(view, 1233, out)).toBe(4);
    expect(String.fromCharCode(...out.subarray(0, 4))).toBe('1234');
    expect(typeof spec.width === 'function' ? spec.width(view) : spec.width).toBe(4);
    const small = { state: EditorState.create({ doc: 'a' }) } as never;
    expect(typeof spec.width === 'function' ? spec.width(small) : spec.width).toBe(2);
    expect(spec.align).toBe('right');
  });
});

describe('GLSL line mapping (§7.5.5, dev builds)', () => {
  it('maps lines after `#include <glyphpad/frame>` back to the pass source', () => {
    const src = ['#version 300 es', 'precision mediump float;', '#include <glyphpad/frame>', 'out vec4 o;', 'void main() { nope; }'].join('\n');
    // The include expands to the FrameInfo block; the driver reports lines of the expanded source.
    const added = FRAME_GLSL.split('\n').length - 1;
    const log = `ERROR: 0:${5 + added}: 'nope' : undeclared identifier\nERROR: 0:2: 'x' : something`;
    const mapped = mapShaderLog(log, src, 'fragment');
    expect(mapped).toContain("ERROR: fragment:5: 'nope' : undeclared identifier");
    expect(mapped).toContain('5 | void main() { nope; }');
    expect(mapped).toContain('ERROR: fragment:2:');
    expect(mapShaderLog('ERROR: 0:4: x', src, 'fragment')).toContain('<glyphpad/frame>:2:');
    expect(mapShaderLog('ERROR: 0:3: x', 'a\nb\nc', 'vertex')).toBe('ERROR: vertex:3: x\n    3 | c');
  });
});
