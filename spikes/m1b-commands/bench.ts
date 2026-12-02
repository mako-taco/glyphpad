// M1b spike: per-keystroke cost of the extension system, history and commands on a 1M-line doc.
// Run: pnpm spike:m1b  (node --expose-gc --max-semi-space-size=256 so the window doesn't GC)
import {
  cursorLineDown,
  deleteCharBackward,
  EditorState,
  history,
  insertText,
  moveLineDown,
  SelectionBuilder,
  selectAllOccurrences,
  StateField,
  Facet,
  undo,
  type Extension,
  type StateCommand,
  type Transaction,
} from 'glyphpad';
import { fmt, gc, makeText, writeJson } from '../lib/bench.js';

const LINES = process.argv.includes('--quick') ? 100_000 : 1_000_000;
const KEYS = 2000;
const out: Record<string, number> = { lines: LINES };

const base = Array.from({ length: LINES }, (_, i) => `    line ${i} ${makeText(40, i).replace(/\n/g, ' ')}`).join('\n');

function heap(): number {
  return process.memoryUsage().heapUsed;
}

/** Mean ms and bytes per keystroke for `n` keystrokes through `step`. */
function measure(name: string, extensions: Extension, step: (state: EditorState, i: number) => EditorState, cursors = 1): void {
  const sb = new SelectionBuilder();
  for (let c = 0; c < cursors; c++) sb.add(Math.floor(((c + 0.5) * base.length) / cursors));
  let state = EditorState.create({ doc: base, selection: sb.finish(), extensions });
  for (let i = 0; i < 200; i++) state = step(state, i);
  gc();
  const h0 = heap();
  const t0 = performance.now();
  for (let i = 0; i < KEYS; i++) state = step(state, i);
  const dt = (performance.now() - t0) / KEYS;
  const bytes = (heap() - h0) / KEYS;
  out[`${name}Ms`] = dt;
  out[`${name}Bytes`] = Math.round(bytes);
  console.log(`${name.padEnd(28)} ${fmt(dt).padStart(10)}  ${Math.round(bytes).toString().padStart(7)} B/key`);
}

const viaCommand =
  (cmd: StateCommand<{ text: string }>, time: (i: number) => number) =>
  (state: EditorState, i: number): EditorState => {
    let next = state;
    cmd({ state, dispatch: (tr: Transaction) => (next = state.update({ changes: tr.changes, selection: tr.selection, annotations: tr.annotations, time: time(i) }).state) }, { text: 'x' });
    return next;
  };

const raw = (state: EditorState): EditorState => {
  const p = state.selection.head(0);
  return state.update({ changes: { from: p, insert: 'x' }, selection: { anchor: p + 1 }, userEvent: 'input.type' }).state;
};

// Ten facets and fields that don't depend on the doc: the cost of a configured but idle extension set.
const idle: Extension[] = [];
for (let i = 0; i < 10; i++) {
  const f = Facet.define<number>();
  idle.push(f.of(i), f.compute(['selection'], (s) => s.selection.main));
  idle.push(StateField.define({ create: () => i, update: (v) => v }));
}

console.log(`doc: ${LINES} lines, ${(base.length / 1048576).toFixed(1)} MB`);
measure('rawTransaction', [], raw);
measure('rawWith10IdleExtensions', idle, raw);
measure('rawWithHistory', history(), (s, i) => {
  const p = s.selection.head(0);
  return s.update({ changes: { from: p, insert: 'x' }, selection: { anchor: p + 1 }, userEvent: 'input.type', time: i * 50 }).state;
});
measure('insertTextGrouped', history(), viaCommand(insertText, (i) => i * 50));
measure('insertTextUngrouped', history(), viaCommand(insertText, (i) => i * 1000));
measure('insertText100Cursors', history(), viaCommand(insertText, (i) => i * 50), 100);
measure('deleteCharBackward', history(), viaCommand(deleteCharBackward as StateCommand<{ text: string }>, (i) => i * 50));

function timeCommand(name: string, cmd: StateCommand, state: EditorState, reps = 5): EditorState {
  let next = state;
  const t0 = performance.now();
  for (let r = 0; r < reps; r++) cmd({ state, dispatch: (tr) => (next = tr.state) });
  out[`${name}Ms`] = (performance.now() - t0) / reps;
  console.log(`${name.padEnd(28)} ${fmt(out[`${name}Ms`]!).padStart(10)}`);
  return next;
}

{
  const sb = new SelectionBuilder();
  for (let c = 0; c < 10_000; c++) sb.add(Math.floor(((c + 0.5) * base.length) / 10_000));
  const s = EditorState.create({ doc: base, selection: sb.finish(), extensions: history() });
  timeCommand('cursorLineDown10kCursors', cursorLineDown, s);
  timeCommand('moveLineDown10kCursors', moveLineDown, s);
  const one = EditorState.create({ doc: base, selection: { anchor: 4 }, extensions: history() });
  timeCommand('selectAllOccurrencesLine', selectAllOccurrences, one, 1);
  // Undo of one group that holds 2000 grouped keystrokes.
  let st = one;
  for (let i = 0; i < 2000; i++) st = viaCommand(insertText, (k) => k)(st, i);
  timeCommand('undo2000KeyGroup', undo, st);
}

writeJson('spikes/m1b-commands/out/results.json', out);
