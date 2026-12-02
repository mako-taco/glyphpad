import { cellColumnAt, posAtCellColumn } from '../layout/grid.js';
import { SelectionBuilder, type SelectionSet } from '../state/selection.js';
import type { EditorState } from '../state/transaction.js';
import type { CommandTarget, StateCommand } from './command.js';
import { nextCluster } from './text.js';

// Box (column) selection (plan §9.4). A box is an anchor and a head in visual (line, cell column)
// space; each line in it becomes one range over [startCol, endCol), with a wide character that
// straddles an edge included whole and lines shorter than the start column given an empty cursor
// at their end. The head column may lie past the line end. The geometry is remembered per
// SelectionSet, so the keyboard can grow a box that the mouse started; any other selection change
// starts a new box from the main range.

const builder = new SelectionBuilder();
const boxes = new WeakMap<SelectionSet, Int32Array>();

/** The box selection from (aLine, aCol) to (hLine, hCol); the main range is on the head line. */
export function boxSelection(state: EditorState, aLine: number, aCol: number, hLine: number, hCol: number): SelectionSet {
  const doc = state.doc;
  const tab = state.tabSize;
  const l0 = Math.min(aLine, hLine);
  const l1 = Math.max(aLine, hLine);
  const c0 = Math.min(aCol, hCol);
  const c1 = Math.max(aCol, hCol);
  const forward = hCol >= aCol;
  for (let line = l0; line <= l1; line++) {
    const from = posAtCellColumn(doc, line, c0, tab);
    let to = from;
    if (c1 > c0) {
      to = posAtCellColumn(doc, line, c1, tab);
      if (to < doc.lineEnd(line) && cellColumnAt(doc, doc.lineStart(line), to, tab) < c1) to = nextCluster(doc, to);
    }
    if (forward) builder.add(from, to);
    else builder.add(to, from);
  }
  const set = builder.finish(hLine - l0);
  boxes.set(set, Int32Array.of(aLine, aCol, hLine, hCol));
  return set;
}

/** The box behind `sel` as [anchor line, anchor column, head line, head column], or a new one from its main range. */
export function boxOf(state: EditorState, sel: SelectionSet = state.selection): Int32Array {
  const known = boxes.get(sel);
  if (known) return known;
  const doc = state.doc;
  const tab = state.tabSize;
  const a = sel.anchor(sel.main);
  const h = sel.head(sel.main);
  const al = doc.lineNumberAt(a);
  const hl = doc.lineNumberAt(h);
  return Int32Array.of(al, cellColumnAt(doc, doc.lineStart(al), a, tab), hl, cellColumnAt(doc, doc.lineStart(hl), h, tab));
}

/** Moves the box head by `lines` and `cols`; false when it can't move. */
export function moveBox(target: CommandTarget, lines: number, cols: number, id: string): boolean {
  const { state } = target;
  const b = boxOf(state);
  const hLine = Math.max(0, Math.min(state.doc.lineCount - 1, b[2]! + lines));
  const hCol = Math.max(0, b[3]! + cols);
  if (hLine === b[2] && hCol === b[3]) return false;
  target.dispatch(state.update({ selection: boxSelection(state, b[0]!, b[1]!, hLine, hCol), userEvent: `command.${id}`, scrollIntoView: true }));
  return true;
}

function box(id: string, lines: number, cols: number): StateCommand {
  return (target) => moveBox(target, lines, cols, id);
}

export const boxSelectUp = box('editor.boxSelectUp', -1, 0);
export const boxSelectDown = box('editor.boxSelectDown', 1, 0);
export const boxSelectLeft = box('editor.boxSelectLeft', 0, -1);
export const boxSelectRight = box('editor.boxSelectRight', 0, 1);
