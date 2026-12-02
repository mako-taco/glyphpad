import { expect } from 'vitest';
import { EditorState, SelectionBuilder, Transaction, type Extension, type SelectionSet, type StateCommand } from '../src/index.js';

/**
 * Cursor notation for command fixtures: `|` is a head, `^` an anchor. A lone `|` is a cursor;
 * `^…|` is a forward range and `|…^` a backward one. The main range is the last unless a head is
 * written `‖`.
 */
export function parse(text: string, extensions: Extension = []): EditorState {
  let doc = '';
  const marks: { kind: string; pos: number }[] = [];
  for (const ch of text) {
    if (ch === '|' || ch === '^' || ch === '‖') marks.push({ kind: ch, pos: doc.length });
    else doc += ch;
  }
  const b = new SelectionBuilder();
  let main = -1;
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i]!;
    const next = marks[i + 1];
    if (m.kind === '^') {
      if (!next || next.kind === '^') throw new Error(`anchor without head in ${JSON.stringify(text)}`);
      if (next.kind === '‖') main = b.count;
      b.add(m.pos, next.pos);
      i++;
    } else {
      if (m.kind === '‖') main = b.count;
      if (next && next.kind === '^') {
        b.add(next.pos, m.pos);
        i++;
      } else b.add(m.pos);
    }
  }
  if (b.count === 0) b.add(0);
  return EditorState.create({ doc, selection: b.finish(main < 0 ? undefined : main), extensions });
}

export function format(state: EditorState): string {
  const sel = state.selection;
  const doc = state.sliceDoc();
  const at: string[][] = Array.from({ length: doc.length + 1 }, () => []);
  for (let i = 0; i < sel.count; i++) {
    const head = i === sel.main && sel.count > 1 && i !== sel.count - 1 ? '‖' : '|';
    if (sel.anchor(i) !== sel.head(i)) at[sel.anchor(i)]!.push('^');
    at[sel.head(i)]!.push(head);
  }
  let out = '';
  for (let p = 0; p <= doc.length; p++) out += at[p]!.join('') + (p < doc.length ? doc[p] : '');
  return out;
}

/** Runs `command` on `before` and returns the resulting state, or null when it returned false. */
export function run<A>(command: StateCommand<A>, state: EditorState, args?: A): { state: EditorState; tr: Transaction | null; applied: boolean } {
  let tr: Transaction | null = null;
  const applied = command(
    {
      state,
      dispatch: (t) => {
        if (tr) throw new Error('a command dispatched twice');
        tr = t;
      },
    },
    args as Readonly<A> | undefined,
  );
  if (applied !== (tr !== null)) throw new Error(`command returned ${applied} but ${tr ? 'dispatched' : 'did not dispatch'}`);
  return { state: tr ? (tr as Transaction).state : state, tr, applied };
}

/** Asserts `command` turns `before` into `after` (notation above); `after = null` means it doesn't apply. */
export function fx<A>(command: StateCommand<A>, before: string, after: string | null, options: { extensions?: Extension; args?: A } = {}): Transaction | null {
  const r = run(command, parse(before, options.extensions), options.args);
  if (after === null) {
    expect(r.applied, `expected ${JSON.stringify(before)} not to apply`).toBe(false);
    return null;
  }
  expect(r.applied, `expected ${JSON.stringify(before)} to apply`).toBe(true);
  expect(format(r.state)).toBe(after);
  return r.tr;
}

export function selectionOf(state: EditorState): SelectionSet {
  return state.selection;
}
