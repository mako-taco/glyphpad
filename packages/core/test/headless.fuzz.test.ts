import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  builtinCommands,
  commentTokens,
  EditorState,
  history,
  redo,
  SelectionBuilder,
  Transaction,
  undo,
  type CursorMoveTarget,
  type TransactionSpec,
} from '../src/index.js';

// M1 exit criterion (plan §20): a headless editor driven by random command sequences stays
// consistent with a plain string model, and full undo/redo round-trips the document.

const ALPHABET = ['a', 'b', 'Z', ' ', ' ', '\t', '\n', '\n', '(', ')', '{', '}', '_', '.', '-', 'é', 'e\u0301', '👩‍💻', '/'];
const MOVES: CursorMoveTarget[] = ['left', 'right', 'wordLeft', 'wordRight', 'up', 'down', 'lineStart', 'lineStartHard', 'lineEnd', 'docStart', 'docEnd', 'matchingBracket'];

const textArb = fc.array(fc.constantFrom(...ALPHABET), { maxLength: 40 }).map((a) => a.join(''));
const opArb = fc.record({
  command: fc.nat(builtinCommands.length - 1),
  text: fc.array(fc.constantFrom(...ALPHABET), { minLength: 1, maxLength: 4 }).map((a) => a.join('')),
  to: fc.constantFrom(...MOVES),
  count: fc.integer({ min: 1, max: 3 }),
  select: fc.boolean(),
  gap: fc.constantFrom(5, 50, 800),
});

function applyToModel(model: string, tr: Transaction): string {
  const parts: [number, number, string][] = [];
  tr.changes.iterChanges((fromA, toA, _fb, _tb, inserted) => parts.push([fromA, toA, inserted]));
  for (let i = parts.length - 1; i >= 0; i--) {
    const [from, to, text] = parts[i]!;
    model = model.slice(0, from) + text + model.slice(to);
  }
  return model;
}

function checkState(state: EditorState, model: string): void {
  expect(state.sliceDoc()).toBe(model);
  expect(state.doc.length).toBe(model.length);
  expect(state.doc.lineCount).toBe(model.split('\n').length);
  state.doc.checkInvariants();
  const sel = state.selection;
  expect(sel.main).toBeLessThan(sel.count);
  for (let i = 0; i < sel.count; i++) {
    expect(sel.to(i)).toBeLessThanOrEqual(model.length);
    if (i > 0) expect(sel.from(i)).toBeGreaterThanOrEqual(sel.to(i - 1));
  }
}

describe('headless editor fuzz', () => {
  it('random command sequences match a string model; undo/redo round-trip', () => {
    fc.assert(
      fc.property(
        textArb,
        fc.array(fc.tuple(fc.nat(60), fc.nat(60)), { minLength: 1, maxLength: 4 }),
        fc.array(opArb, { minLength: 1, maxLength: 40 }),
        fc.constantFrom('    ', '  ', '\t'),
        (doc, ranges, ops, indentUnit) => {
          const sb = new SelectionBuilder();
          for (const [a, h] of ranges) sb.add(a % (doc.length + 1), h % (doc.length + 1));
          let state = EditorState.create({
            doc,
            selection: sb.finish(),
            extensions: [history(), commentTokens.of({ line: '//' }), EditorState.indentUnit.of(indentUnit)],
          });
          const initial = state.sliceDoc();
          let model = initial;
          let time = 0;
          const dispatchAt = (t: number) => (tr: Transaction) => {
            const spec: TransactionSpec = {
              changes: tr.changes,
              selection: tr.selection,
              effects: tr.effects,
              annotations: tr.annotations,
              scrollIntoView: tr.scrollIntoView,
              time: t,
            };
            const stamped = state.update(spec);
            model = applyToModel(model, stamped);
            state = stamped.state;
          };

          for (const op of ops) {
            time += op.gap;
            const info = builtinCommands[op.command]!;
            const args = info.id === 'editor.cursorMove' ? { to: op.to, count: op.count, select: op.select } : { text: op.text };
            info.run({ state, dispatch: dispatchAt(time) }, args);
            checkState(state, model);
          }

          const final = state.sliceDoc();
          let undone = 0;
          while (undo({ state, dispatch: dispatchAt((time += 1000)) })) {
            checkState(state, model);
            if (++undone > 1000) throw new Error('undo did not terminate');
          }
          expect(state.sliceDoc()).toBe(initial);
          for (let i = 0; i < undone; i++) {
            expect(redo({ state, dispatch: dispatchAt((time += 1000)) })).toBe(true);
            checkState(state, model);
          }
          expect(state.sliceDoc()).toBe(final);
        },
      ),
      { numRuns: 400 },
    );
  });

  it('typing and deleting with many cursors stays consistent with the model', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom('type', 'back', 'fwd', 'newline', 'down', 'wordLeft'), fc.constantFrom(...ALPHABET)), { minLength: 1, maxLength: 60 }),
        (ops) => {
          const lines = Array.from({ length: 12 }, (_, i) => `line ${i} (x)`);
          const doc = lines.join('\n');
          const sb = new SelectionBuilder();
          for (let i = 0; i < 12; i += 2) sb.add(i * 11 + 5);
          let state = EditorState.create({ doc, selection: sb.finish(), extensions: history() });
          let model = doc;
          const dispatch = (tr: Transaction) => {
            model = applyToModel(model, tr);
            state = tr.state;
          };
          const byId = new Map(builtinCommands.map((c) => [c.id, c.run]));
          for (const [kind, ch] of ops) {
            const id = {
              type: 'editor.insertText',
              back: 'editor.deleteCharBackward',
              fwd: 'editor.deleteCharForward',
              newline: 'editor.insertNewlineAndIndent',
              down: 'editor.cursorLineDown',
              wordLeft: 'editor.selectWordLeft',
            }[kind];
            byId.get(id)!({ state, dispatch }, { text: ch });
            checkState(state, model);
          }
          while (undo({ state, dispatch }));
          expect(state.sliceDoc()).toBe(doc);
        },
      ),
      { numRuns: 300 },
    );
  });
});
