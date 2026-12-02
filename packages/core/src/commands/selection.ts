import { SelectionBuilder, SelectionSet } from '../state/selection.js';
import { EditorState } from '../state/transaction.js';
import type { TextBuffer } from '../text/piece-tree.js';
import type { CommandTarget, StateCommand } from './command.js';
import { CLASS_WORD, charClass, columnAt, indentLength, nextCluster, posAtColumn, prevCluster, wordAt, wordLeft, wordRight } from './text.js';

// Selection and cursor-motion commands (plan §10.1). Each acts on every range and dispatches one
// transaction tagged 'command.<id>'; it returns false when the selection wouldn't change.

const builder = new SelectionBuilder();
const word = new Int32Array(2);

function setSelection(target: CommandTarget, sel: SelectionSet, id: string): boolean {
  if (samePositions(sel, target.state.selection)) return false;
  target.dispatch(target.state.update({ selection: sel, userEvent: `command.${id}`, scrollIntoView: true }));
  return true;
}

/** Goal columns alone don't count as a change: a motion that moves nothing doesn't apply. */
function samePositions(a: SelectionSet, b: SelectionSet): boolean {
  if (a.count !== b.count || a.main !== b.main) return false;
  for (let i = 0; i < a.count; i++) if (a.anchor(i) !== b.anchor(i) || a.head(i) !== b.head(i)) return false;
  return true;
}

export type CursorMoveTarget =
  | 'left'
  | 'right'
  | 'wordLeft'
  | 'wordRight'
  | 'up'
  | 'down'
  | 'lineStart'
  | 'lineStartHard'
  | 'lineEnd'
  | 'docStart'
  | 'docEnd'
  | 'matchingBracket';

export interface CursorMoveArgs {
  readonly to: CursorMoveTarget;
  /** Repetitions. Default 1. */
  readonly count?: number;
  /** Extend the selection instead of moving the cursor. Default false. */
  readonly select?: boolean;
}

// Goal column out-parameter of moveHead (MEM-7 style: no result object).
let goalOut = -1;

function moveHead(state: EditorState, head: number, goal: number, to: CursorMoveTarget): number {
  const doc = state.doc;
  goalOut = -1;
  switch (to) {
    case 'left':
      return prevCluster(doc, head);
    case 'right':
      return nextCluster(doc, head);
    case 'wordLeft':
      return wordLeft(doc, head, state.facet(EditorState.wordChars));
    case 'wordRight':
      return wordRight(doc, head, state.facet(EditorState.wordChars));
    case 'up':
    case 'down': {
      const line = doc.lineNumberAt(head);
      const tab = state.tabSize;
      const col = goal >= 0 ? goal : columnAt(doc, doc.lineStart(line), head, tab);
      goalOut = col;
      const target = to === 'up' ? line - 1 : line + 1;
      if (target < 0) return 0;
      if (target >= doc.lineCount) return doc.length;
      return posAtColumn(doc, target, col, tab);
    }
    case 'lineStart': {
      const line = doc.lineNumberAt(head);
      const start = doc.lineStart(line);
      const text = start + indentLength(doc, line);
      return head === text ? start : text;
    }
    case 'lineStartHard':
      return doc.lineStart(doc.lineNumberAt(head));
    case 'lineEnd':
      return doc.lineEnd(doc.lineNumberAt(head));
    case 'docStart':
      return 0;
    case 'docEnd':
      return doc.length;
    case 'matchingBracket':
      return matchingBracket(doc, head);
  }
}

const OPEN = '([{';
const CLOSE = ')]}';
const BRACKET_SCAN_LIMIT = 100_000;

/**
 * The position just past the bracket matching the one at or before `pos`, or `pos` when there is
 * none. Plain scan, no syntax awareness; M5 replaces it with tree-based matching.
 */
function matchingBracket(doc: TextBuffer, pos: number): number {
  for (const at of [pos, pos - 1]) {
    if (at < 0 || at >= doc.length) continue;
    const ch = String.fromCharCode(doc.charCodeAt(at));
    const open = OPEN.indexOf(ch);
    const close = CLOSE.indexOf(ch);
    if (open < 0 && close < 0) continue;
    const dir = open >= 0 ? 1 : -1;
    const self = doc.charCodeAt(at);
    const other = (open >= 0 ? CLOSE[open] : OPEN[close])!.charCodeAt(0);
    let depth = 0;
    const limit = Math.min(BRACKET_SCAN_LIMIT, dir > 0 ? doc.length - at : at + 1);
    for (let i = 0, p = at; i < limit; i++, p += dir) {
      const c = doc.charCodeAt(p);
      if (c === self) depth++;
      else if (c === other && --depth === 0) return dir > 0 ? p + 1 : p;
    }
  }
  return pos;
}

function moveSelection(target: CommandTarget, to: CursorMoveTarget, select: boolean, count: number, id: string): boolean {
  const { state } = target;
  const sel = state.selection;
  for (let i = 0; i < sel.count; i++) {
    const anchor = sel.anchor(i);
    let head = sel.head(i);
    let goal = sel.goalCol(i);
    // Plain left/right on a non-empty range collapses it, like VS Code.
    if (!select && anchor !== head && (to === 'left' || to === 'right')) {
      const p = to === 'left' ? sel.from(i) : sel.to(i);
      builder.add(p, p);
      continue;
    }
    for (let n = 0; n < count; n++) {
      head = moveHead(state, head, goal, to);
      goal = goalOut;
    }
    builder.add(select ? anchor : head, head, goal);
  }
  return setSelection(target, builder.finish(sel.main), id);
}

/** Moves or extends every range: `{to, count, select}`. */
export const cursorMove: StateCommand<CursorMoveArgs> = (target, args) =>
  !!args && moveSelection(target, args.to, !!args.select, args.count ?? 1, 'editor.cursorMove');

function motion(id: string, to: CursorMoveTarget, select: boolean): StateCommand {
  return (target) => moveSelection(target, to, select, 1, id);
}

export const cursorCharLeft = motion('editor.cursorCharLeft', 'left', false);
export const cursorCharRight = motion('editor.cursorCharRight', 'right', false);
export const cursorWordLeft = motion('editor.cursorWordLeft', 'wordLeft', false);
export const cursorWordRight = motion('editor.cursorWordRight', 'wordRight', false);
export const cursorLineUp = motion('editor.cursorLineUp', 'up', false);
export const cursorLineDown = motion('editor.cursorLineDown', 'down', false);
export const cursorLineStart = motion('editor.cursorLineStart', 'lineStart', false);
export const cursorLineStartHard = motion('editor.cursorLineStartHard', 'lineStartHard', false);
export const cursorLineEnd = motion('editor.cursorLineEnd', 'lineEnd', false);
export const cursorDocStart = motion('editor.cursorDocStart', 'docStart', false);
export const cursorDocEnd = motion('editor.cursorDocEnd', 'docEnd', false);
export const cursorMatchingBracket = motion('editor.cursorMatchingBracket', 'matchingBracket', false);

export const selectCharLeft = motion('editor.selectCharLeft', 'left', true);
export const selectCharRight = motion('editor.selectCharRight', 'right', true);
export const selectWordLeft = motion('editor.selectWordLeft', 'wordLeft', true);
export const selectWordRight = motion('editor.selectWordRight', 'wordRight', true);
export const selectLineUp = motion('editor.selectLineUp', 'up', true);
export const selectLineDown = motion('editor.selectLineDown', 'down', true);
export const selectLineStart = motion('editor.selectLineStart', 'lineStart', true);
export const selectLineStartHard = motion('editor.selectLineStartHard', 'lineStartHard', true);
export const selectLineEnd = motion('editor.selectLineEnd', 'lineEnd', true);
export const selectDocStart = motion('editor.selectDocStart', 'docStart', true);
export const selectDocEnd = motion('editor.selectDocEnd', 'docEnd', true);
export const selectMatchingBracket = motion('editor.selectMatchingBracket', 'matchingBracket', true);

export const selectAll: StateCommand = (target) =>
  setSelection(target, SelectionSet.range(0, target.state.doc.length), 'editor.selectAll');

/** Extends each range to whole lines; a range that already covers whole lines grows by one line. */
export const selectLine: StateCommand = (target) => {
  const { state } = target;
  const doc = state.doc;
  const sel = state.selection;
  for (let i = 0; i < sel.count; i++) {
    const from = sel.from(i);
    const to = sel.to(i);
    const fromLine = doc.lineNumberAt(from);
    const start = doc.lineStart(fromLine);
    let toLine = doc.lineNumberAt(to);
    const whole = from === start && to > from && (to === doc.lineStart(toLine) || to === doc.length);
    if (whole && to === doc.lineStart(toLine)) toLine--;
    if (whole) toLine++;
    const end = toLine + 1 < doc.lineCount ? doc.lineStart(toLine + 1) : doc.length;
    builder.add(start, Math.max(end, to));
  }
  return setSelection(target, builder.finish(sel.main), 'editor.selectLine');
};

/** Selects the word around each empty cursor. */
export const selectWord: StateCommand = (target) => {
  const { state } = target;
  const sel = state.selection;
  const wc = state.facet(EditorState.wordChars);
  for (let i = 0; i < sel.count; i++) {
    if (sel.isEmpty(i) && wordAt(state.doc, sel.head(i), wc, word)) builder.add(word[0]!, word[1]!);
    else builder.add(sel.anchor(i), sel.head(i));
  }
  return setSelection(target, builder.finish(sel.main), 'editor.selectWord');
};

/** Collapses every range to its head. */
export const collapseSelection: StateCommand = (target) => {
  const sel = target.state.selection;
  for (let i = 0; i < sel.count; i++) builder.add(sel.head(i));
  return setSelection(target, builder.finish(sel.main), 'editor.collapseSelection');
};

/** Keeps only the main range. */
export const clearSecondaryCursors: StateCommand = (target) => {
  const sel = target.state.selection;
  if (sel.count === 1) return false;
  const m = sel.main;
  return setSelection(target, SelectionSet.range(sel.anchor(m), sel.head(m), sel.goalCol(m)), 'editor.clearSecondaryCursors');
};

function addCursorVertical(id: string, dir: -1 | 1): StateCommand {
  return (target) => {
    const { state } = target;
    const doc = state.doc;
    const sel = state.selection;
    const tab = state.tabSize;
    let main = sel.main;
    let added = false;
    for (let i = 0; i < sel.count; i++) builder.add(sel.anchor(i), sel.head(i), sel.goalCol(i));
    for (let i = 0; i < sel.count; i++) {
      const head = sel.head(i);
      const line = doc.lineNumberAt(head) + dir;
      if (line < 0 || line >= doc.lineCount) continue;
      const goal = sel.goalCol(i);
      const col = goal >= 0 ? goal : columnAt(doc, doc.lineStart(line - dir), head, tab);
      const p = posAtColumn(doc, line, col, tab);
      if (i === sel.main) main = builder.count;
      builder.add(p, p, col);
      added = true;
    }
    if (!added) {
      builder.clear();
      return false;
    }
    return setSelection(target, builder.finish(main), id);
  };
}

export const addCursorAbove = addCursorVertical('editor.addCursorAbove', -1);
export const addCursorBelow = addCursorVertical('editor.addCursorBelow', 1);

/** Splits each multi-line range into one range per line, keeping the text selected. */
export const splitSelectionIntoLines: StateCommand = (target) => {
  const { state } = target;
  const doc = state.doc;
  const sel = state.selection;
  let main = sel.main;
  for (let i = 0; i < sel.count; i++) {
    const from = sel.from(i);
    const to = sel.to(i);
    const fromLine = doc.lineNumberAt(from);
    const toLine = doc.lineNumberAt(to);
    if (fromLine === toLine) {
      if (i === sel.main) main = builder.count;
      builder.add(sel.anchor(i), sel.head(i));
      continue;
    }
    for (let line = fromLine; line <= toLine; line++) {
      const start = Math.max(from, doc.lineStart(line));
      const end = Math.min(to, doc.lineEnd(line));
      if (line === toLine && end === doc.lineStart(line) && line > fromLine) break;
      if (i === sel.main) main = builder.count;
      builder.add(start, end);
    }
  }
  return setSelection(target, builder.finish(main), 'editor.splitSelectionIntoLines');
};

function occurrenceQuery(state: EditorState): { text: string; wholeWord: boolean; from: number; to: number } | null {
  const sel = state.selection;
  const m = sel.main;
  if (!sel.isEmpty(m)) {
    const from = sel.from(m);
    const to = sel.to(m);
    // A selection that is exactly one word (as Ctrl+D from a cursor leaves it) matches whole words only.
    const isWord = wordAt(state.doc, from, state.facet(EditorState.wordChars), word) && word[0] === from && word[1] === to;
    return { text: state.sliceDoc(from, to), wholeWord: isWord, from, to };
  }
  if (!wordAt(state.doc, sel.head(m), state.facet(EditorState.wordChars), word)) return null;
  return { text: state.sliceDoc(word[0]!, word[1]!), wholeWord: true, from: word[0]!, to: word[1]! };
}

function isWholeWord(state: EditorState, from: number, to: number): boolean {
  const doc = state.doc;
  const wc = state.facet(EditorState.wordChars);
  return (from === 0 || charClass(doc.charCodeAt(from - 1), wc) !== CLASS_WORD) && (to === doc.length || charClass(doc.charCodeAt(to), wc) !== CLASS_WORD);
}

/**
 * Ctrl+D: with an empty main cursor, selects the word under it; otherwise adds the next
 * occurrence of the main range's text (wrapping), as the new main range.
 */
export const selectNextOccurrence: StateCommand = (target) => {
  const { state } = target;
  const sel = state.selection;
  const q = occurrenceQuery(state);
  if (!q) return false;
  if (sel.isEmpty(sel.main)) {
    for (let i = 0; i < sel.count; i++) {
      if (i === sel.main) builder.add(q.from, q.to);
      else builder.add(sel.anchor(i), sel.head(i));
    }
    return setSelection(target, builder.finish(sel.main), 'editor.selectNextOccurrence');
  }
  const n = q.text.length;
  const found = nextOccurrence(state, q, sel.to(sel.count - 1));
  if (found < 0) return false;
  for (let i = 0; i < sel.count; i++) builder.add(sel.anchor(i), sel.head(i));
  builder.add(found, found + n);
  return setSelection(target, builder.finish(), 'editor.selectNextOccurrence');
};

/** The next unselected occurrence of `q` at or after `after`, wrapping once; -1 when none. */
function nextOccurrence(state: EditorState, q: { text: string; wholeWord: boolean }, after: number): number {
  const text = state.sliceDoc();
  const n = q.text.length;
  for (let from = after, pass = 0; pass < 2; pass++, from = 0) {
    for (let at = text.indexOf(q.text, from); at >= 0; at = text.indexOf(q.text, at + 1)) {
      if (pass === 1 && at >= after) break;
      if (!q.wholeWord || isWholeWord(state, at, at + n)) return rangeSelected(state.selection, at, at + n) ? -1 : at;
    }
  }
  return -1;
}

/**
 * Ctrl+K Ctrl+D: moves the main range to the next occurrence of its text, so an unwanted match
 * can be skipped while adding occurrences.
 */
export const skipOccurrence: StateCommand = (target) => {
  const { state } = target;
  const sel = state.selection;
  const q = occurrenceQuery(state);
  if (!q || q.text.length === 0) return false;
  const found = nextOccurrence(state, q, q.to);
  if (found < 0) return false;
  for (let i = 0; i < sel.count; i++) if (i !== sel.main) builder.add(sel.anchor(i), sel.head(i));
  builder.add(found, found + q.text.length);
  return setSelection(target, builder.finish(builder.count - 1), 'editor.skipOccurrence');
};

/**
 * VS Code's Shift+Alt+I: a cursor at the end of every line each non-empty range touches (a line
 * the range only reaches at column 0 is left out); empty cursors stay where they are.
 */
export const addCursorsToLineEnds: StateCommand = (target) => {
  const { state } = target;
  const doc = state.doc;
  const sel = state.selection;
  let main = 0;
  for (let i = 0; i < sel.count; i++) {
    if (sel.isEmpty(i)) {
      if (i === sel.main) main = builder.count;
      builder.add(sel.head(i));
      continue;
    }
    const from = sel.from(i);
    const to = sel.to(i);
    const fromLine = doc.lineNumberAt(from);
    let toLine = doc.lineNumberAt(to);
    if (toLine > fromLine && to === doc.lineStart(toLine)) toLine--;
    for (let line = fromLine; line <= toLine; line++) {
      if (i === sel.main) main = builder.count;
      builder.add(doc.lineEnd(line));
    }
  }
  return setSelection(target, builder.finish(main), 'editor.addCursorsToLineEnds');
};

function rangeSelected(sel: SelectionSet, from: number, to: number): boolean {
  for (let i = 0; i < sel.count; i++) if (sel.from(i) === from && sel.to(i) === to) return true;
  return false;
}

/** Selects every occurrence of the main range's text (or of the word under an empty cursor). */
export const selectAllOccurrences: StateCommand = (target) => {
  const { state } = target;
  const q = occurrenceQuery(state);
  if (!q || q.text.length === 0) return false;
  const text = state.sliceDoc();
  const n = q.text.length;
  let main = 0;
  for (let at = text.indexOf(q.text); at >= 0; at = text.indexOf(q.text, at + n)) {
    if (q.wholeWord && !isWholeWord(state, at, at + n)) continue;
    if (at === q.from) main = builder.count;
    builder.add(at, at + n);
  }
  return setSelection(target, builder.finish(main), 'editor.selectAllOccurrences');
};
