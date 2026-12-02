import { describe, expect, it } from 'vitest';
import { Compartment, EditorState, Facet, Prec, StateEffect, StateField, type Transaction } from '../src/index.js';

const words = Facet.define<string>();
const joined = Facet.define<string, string>({ combine: (v) => v.join(',') });

const counter = StateField.define<number>({
  create: () => 0,
  update: (n, tr) => (tr.docChanged ? n + 1 : n),
});

describe('Facet', () => {
  it('uses the default without providers and combines inputs in order', () => {
    const s = EditorState.create();
    expect(s.facet(words)).toEqual([]);
    expect(s.facet(joined)).toBe('');
    const s2 = EditorState.create({ extensions: [words.of('a'), [words.of('b'), words.of('c')]] });
    expect(s2.facet(words)).toEqual(['a', 'b', 'c']);
  });

  it('orders by precedence bucket, then by position', () => {
    const s = EditorState.create({
      extensions: [joined.of('default1'), Prec.low(joined.of('low')), Prec.highest(joined.of('highest')), joined.of('default2'), Prec.high([joined.of('high')])],
    });
    expect(s.facet(joined)).toBe('highest,high,default1,default2,low');
  });

  it('dedupes an extension included twice, keeping the higher precedence', () => {
    const ext = joined.of('x');
    expect(EditorState.create({ extensions: [ext, joined.of('y'), ext] }).facet(joined)).toBe('x,y');
    expect(EditorState.create({ extensions: [joined.of('y'), Prec.high(ext), ext] }).facet(joined)).toBe('x,y');
  });

  it('built-in facets have defaults and take the first value', () => {
    const s = EditorState.create();
    expect(s.tabSize).toBe(4);
    expect(s.readOnly).toBe(false);
    expect(s.facet(EditorState.indentUnit)).toBe('    ');
    const s2 = EditorState.create({ extensions: [EditorState.tabSize.of(2), EditorState.tabSize.of(8), EditorState.readOnly.of(true)] });
    expect(s2.tabSize).toBe(2);
    expect(s2.readOnly).toBe(true);
  });

  it('recomputes computed values only when a dependency changes, keeping identity otherwise', () => {
    let calls = 0;
    const lengths = Facet.define<number>();
    const s0 = EditorState.create({
      doc: 'abc',
      extensions: lengths.compute(['doc'], (s) => {
        calls++;
        return s.doc.length;
      }),
    });
    expect(s0.facet(lengths)).toEqual([3]);
    expect(calls).toBe(1);
    const s1 = s0.update({ selection: { anchor: 1 } }).state;
    expect(calls).toBe(1);
    expect(s1.facet(lengths)).toBe(s0.facet(lengths));
    const s2 = s1.update({ changes: { from: 0, insert: 'x' } }).state;
    expect(calls).toBe(2);
    expect(s2.facet(lengths)).toEqual([4]);
    const s3 = s2.update({ changes: { from: 0, to: 1, insert: 'y' } }).state;
    expect(calls).toBe(3);
    expect(s3.facet(lengths)).toBe(s2.facet(lengths));
  });

  it('computes from fields and other facets, and supports computeN', () => {
    const doubled = Facet.define<number>();
    const many = Facet.define<string>();
    const s0 = EditorState.create({
      extensions: [counter, doubled.from(counter, (n) => n * 2), many.computeN([doubled], (s) => s.facet(doubled).map(String)), many.of('end')],
    });
    expect(s0.facet(doubled)).toEqual([0]);
    expect(s0.facet(many)).toEqual(['0', 'end']);
    const s1 = s0.update({ changes: { from: 0, insert: 'a' } }).state;
    expect(s1.facet(doubled)).toEqual([2]);
    expect(s1.facet(many)).toEqual(['2', 'end']);
  });

  it('rejects computed values for static facets and facets used as extensions', () => {
    const fixed = Facet.define<number>({ static: true });
    expect(() => fixed.compute([], () => 1)).toThrow();
    expect(() => EditorState.create({ extensions: fixed as never })).toThrow(/facet/);
  });

  it('detects cycles', () => {
    const a = Facet.define<number>();
    const b = Facet.define<number>();
    expect(() =>
      EditorState.create({ extensions: [a.compute([b], (s) => s.facet(b).length), b.compute([a], (s) => s.facet(a).length)] }),
    ).toThrow(/cyclic/);
  });
});

describe('StateField', () => {
  it('creates, updates and keeps values across unrelated transactions', () => {
    const s0 = EditorState.create({ extensions: counter });
    expect(s0.field(counter)).toBe(0);
    const s1 = s0.update({ changes: { from: 0, insert: 'a' } }).state;
    expect(s1.field(counter)).toBe(1);
    expect(s1.update({ selection: { anchor: 0 } }).state.field(counter)).toBe(1);
  });

  it('throws for a missing field unless asked not to', () => {
    const s = EditorState.create();
    expect(() => s.field(counter)).toThrow(RangeError);
    expect(s.field(counter, false)).toBeUndefined();
  });

  it('init overrides create, provide adds extensions, duplicates are rejected', () => {
    const label = Facet.define<string, string>({ combine: (v) => v.join('') });
    const named = StateField.define<string>({ create: () => 'x', update: (v) => v, provide: (f) => label.from(f) });
    const s = EditorState.create({ extensions: named.init(() => 'y') });
    expect(s.field(named)).toBe('y');
    expect(s.facet(label)).toBe('y');
    expect(() => EditorState.create({ extensions: [counter, counter.init(() => 5)] })).toThrow(/more than once/);
  });

  it('sees the transaction and can read the new state', () => {
    const seen: string[] = [];
    const watcher = StateField.define<number>({
      create: () => 0,
      update: (v, tr: Transaction) => {
        seen.push(tr.state.sliceDoc());
        return v;
      },
    });
    const next = EditorState.create({ extensions: watcher }).update({ changes: { from: 0, insert: 'hi' } }).state;
    expect(next.field(watcher)).toBe(0);
    expect(seen).toEqual(['hi']);
  });

  it('does not retain the previous state', () => {
    const s0 = EditorState.create({ extensions: counter });
    const s1 = s0.update({ changes: { from: 0, insert: 'a' } }).state;
    expect(s1._tr).toBeNull();
  });
});

describe('Compartment and reconfiguration', () => {
  it('reconfigures a compartment, keeping field values that survive', () => {
    const tabs = new Compartment();
    const s0 = EditorState.create({ extensions: [counter, tabs.of(EditorState.tabSize.of(2))] });
    const s1 = s0.update({ changes: { from: 0, insert: 'a' } }).state;
    expect(s1.field(counter)).toBe(1);
    const tr = s1.update({ effects: tabs.reconfigure(EditorState.tabSize.of(8)) });
    expect(tr.reconfigured).toBe(true);
    const s2 = tr.state;
    expect(s2.tabSize).toBe(8);
    expect(s2.field(counter)).toBe(1);
    expect(tabs.get(s2)).toBeDefined();
    expect(s2.update({ effects: tabs.reconfigure([]) }).state.tabSize).toBe(4);
  });

  it('adds and removes fields through a compartment', () => {
    const slot = new Compartment();
    const s0 = EditorState.create({ extensions: slot.of([]) });
    const s1 = s0.update({ effects: slot.reconfigure(counter) }).state;
    expect(s1.field(counter)).toBe(0);
    const s2 = s1.update({ changes: { from: 0, insert: 'x' } }).state;
    expect(s2.field(counter)).toBe(1);
    const s3 = s2.update({ effects: slot.reconfigure([]) }).state;
    expect(s3.field(counter, false)).toBeUndefined();
  });

  it('StateEffect.reconfigure replaces the base and keeps compartment contents; appendConfig adds', () => {
    const c = new Compartment();
    const s0 = EditorState.create({ extensions: [joined.of('a'), c.of(joined.of('c1'))] });
    const s1 = s0.update({ effects: c.reconfigure(joined.of('c2')) }).state;
    const s2 = s1.update({ effects: StateEffect.reconfigure.of([joined.of('b'), c.of(joined.of('ignored'))]) }).state;
    expect(s2.facet(joined)).toBe('b,c2');
    const s3 = s2.update({ effects: StateEffect.appendConfig.of(joined.of('z')) }).state;
    expect(s3.facet(joined)).toBe('b,c2,z');
  });

  it('keeps static facet values identical when an unrelated reconfiguration leaves them equal', () => {
    const c = new Compartment();
    const s0 = EditorState.create({ extensions: [words.of('a'), c.of([])] });
    const s1 = s0.update({ effects: c.reconfigure(EditorState.tabSize.of(3)) }).state;
    expect(s1.facet(words)).toBe(s0.facet(words));
  });

  it('shares the configuration between states until it changes', () => {
    const s0 = EditorState.create({ extensions: counter });
    const s1 = s0.update({ changes: { from: 0, insert: 'a' } }).state;
    expect(s1.config).toBe(s0.config);
  });
});
