import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AnnotationType, ChangeSet, EditorState, SelectionBuilder, SelectionSet, StateEffectType, Transaction } from '../src/index.js';

describe('EditorState and Transaction', () => {
  it('applies changes and maps the selection by default', () => {
    const s0 = EditorState.create({ doc: 'hello', selection: { anchor: 5 } });
    const tr = s0.update({ changes: { from: 0, insert: '> ' }, userEvent: 'input.type' });
    expect(tr.docChanged).toBe(true);
    expect(tr.state.sliceDoc()).toBe('> hello');
    expect(tr.state.selection.head(0)).toBe(7);
    expect(tr.selectionSet).toBe(false);
    expect(tr.isUserEvent('input')).toBe(true);
    expect(tr.isUserEvent('input.type')).toBe(true);
    expect(tr.isUserEvent('inp')).toBe(false);
    expect(tr.state).toBe(tr.state);
    expect(s0.sliceDoc()).toBe('hello');
  });

  it('accepts an explicit selection in new coordinates and validates it', () => {
    const s0 = EditorState.create({ doc: 'abc' });
    const tr = s0.update({ changes: { from: 3, insert: 'def' }, selection: { anchor: 6 } });
    expect(tr.state.selection.head(0)).toBe(6);
    expect(tr.selectionSet).toBe(true);
    expect(() => s0.update({ selection: { anchor: 4 } })).toThrow(RangeError);
    expect(() => s0.update({ changes: ChangeSet.empty(2) })).toThrow(RangeError);
  });

  it('carries annotations and maps effects', () => {
    const marker = AnnotationType.define<number>('marker');
    const effect = StateEffectType.define<number>({ map: (v, ch) => ch.mapPos(v) });
    const s0 = EditorState.create({ doc: 'abc' });
    const tr = s0.update({ annotations: marker.of(42), effects: [effect.of(2)], scrollIntoView: true });
    expect(tr.annotation(marker)).toBe(42);
    expect(tr.annotation(Transaction.userEvent)).toBeUndefined();
    expect(tr.scrollIntoView).toBe(true);
    const e = tr.effects[0]!;
    expect(e.is(effect)).toBe(true);
    expect(e.map(ChangeSet.of({ from: 0, insert: 'xx' }, 3))!.value).toBe(4);
    expect(tr.docChanged).toBe(false);
    expect(tr.state.doc).toBe(s0.doc);
  });

  it('a multi-cursor edit is one change set', () => {
    const s0 = EditorState.create({
      doc: 'a\nb\nc',
      selection: new SelectionBuilder().add(1).add(3).add(5).finish(),
    });
    const sel = s0.selection;
    const changes = [];
    for (let i = 0; i < sel.count; i++) changes.push({ from: sel.head(i), insert: ';' });
    const tr = s0.update({ changes, userEvent: 'input.type' });
    expect(tr.state.sliceDoc()).toBe('a;\nb;\nc;');
    expect(tr.changes.changeCount).toBe(3);
    expect(Array.from(tr.state.selection.heads())).toEqual([1, 4, 7]);
  });

  it('fuzz: random multi-cursor edits match a string model and keep selections valid', () => {
    const op = fc.record({
      kind: fc.constantFrom('type', 'delete', 'select'),
      text: fc.string({ unit: fc.constantFrom('x', '\n', 'é'), minLength: 1, maxLength: 3 }),
      positions: fc.array(fc.nat(), { minLength: 1, maxLength: 4 }),
    });
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), fc.array(op, { maxLength: 30 }), (initial, ops) => {
        let state = EditorState.create({ doc: initial });
        let model = state.sliceDoc();
        for (const o of ops) {
          const len = model.length;
          if (o.kind === 'select') {
            const b = new SelectionBuilder();
            for (const p of o.positions) b.add(p % (len + 1), (p * 7) % (len + 1));
            state = state.update({ selection: b.finish() }).state;
            continue;
          }
          const sel = state.selection;
          const specs: { from: number; to: number; insert: string }[] = [];
          for (let i = 0; i < sel.count; i++) {
            const from = o.kind === 'delete' && sel.isEmpty(i) ? Math.max(0, sel.from(i) - 1) : sel.from(i);
            const to = sel.to(i);
            if (specs.length && from < specs[specs.length - 1]!.to) continue;
            specs.push({ from, to, insert: o.kind === 'type' ? o.text : '' });
          }
          state = state.update({ changes: specs }).state;
          let next = '';
          let pos = 0;
          for (const c of specs) {
            next += model.slice(pos, c.from) + c.insert;
            pos = c.to;
          }
          model = next + model.slice(pos);
          expect(state.sliceDoc()).toBe(model);
          const s = state.selection;
          for (let i = 0; i < s.count; i++) {
            expect(s.to(i)).toBeLessThanOrEqual(model.length);
            if (i > 0) expect(s.from(i)).toBeGreaterThan(s.to(i - 1));
          }
          expect(s.main).toBeLessThan(s.count);
        }
        state.doc.checkInvariants();
      }),
      { numRuns: 300 },
    );
  });

  it('selection-only transactions keep the document instance', () => {
    const s0 = EditorState.create({ doc: 'abc' });
    const s1 = s0.update({ selection: SelectionSet.range(0, 3) }).state;
    expect(s1.doc).toBe(s0.doc);
    expect(s1.selection.to(0)).toBe(3);
  });
});
