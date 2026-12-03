import { ChangeSetBuilder, type ChangeSet } from '../state/change-set.js';
import { Facet } from '../state/extension.js';
import { SelectionBuilder, type SelectionSet } from '../state/selection.js';
import { EditorState } from '../state/transaction.js';
import type { CommandTarget, StateCommand } from './command.js';
import { columnAt, indentLength, lineBlocks, nextCluster, prevCluster, wordAt, wordLeft, wordRight } from './text.js';

// Editing commands (plan §10.1). Each returns false in a read-only state or when nothing would
// change, and dispatches one transaction for all ranges. Typing and deletion are tagged 'input.*'
// and 'delete.*' so history groups them (§4.4); everything else is 'command.<id>'.

export interface CommentTokens {
  /** Line comment token, e.g. '//' or '#'. */
  readonly line?: string;
}

/** Comment syntax for toggleLineComment; languages provide it (M5). */
export const commentTokens = Facet.define<CommentTokens, CommentTokens>({
  combine: (values) => (values.length > 0 ? values[0]! : {}),
  name: 'commentTokens',
});

const changes = new ChangeSetBuilder();
const sels = new SelectionBuilder();
const word = new Int32Array(2);

function dispatchEdit(target: CommandTarget, cs: ChangeSet, sel: SelectionSet, userEvent: string): boolean {
  if (cs.empty) return false;
  target.dispatch(target.state.update({ changes: cs, selection: sel, userEvent, scrollIntoView: true }));
  return true;
}

// Out-parameters of a per-range edit (no result objects per range).
let editSet = false;
let editFrom = 0;
let editTo = 0;
let editText = '';
let editAnchor = 0;
let editHead = 0;

/**
 * Records the edit for the current range: replace [from, to) with `text`, then place the range at
 * anchor/head, given in the document after this edit alone.
 */
function edit(from: number, to: number, text: string, anchor: number, head: number = anchor): void {
  editSet = true;
  editFrom = from;
  editTo = to;
  editText = text;
  editAnchor = anchor;
  editHead = head;
}

/** Runs `fn` for each range; ranges it doesn't edit are kept. One transaction for all ranges. */
function editRanges(target: CommandTarget, userEvent: string, fn: (state: EditorState, i: number) => void): boolean {
  const { state } = target;
  if (state.readOnly) return false;
  const sel = state.selection;
  let delta = 0;
  let lastEnd = 0;
  for (let i = 0; i < sel.count; i++) {
    editSet = false;
    fn(state, i);
    if (!editSet) {
      const a = sel.anchor(i);
      const h = sel.head(i);
      sels.add((a < lastEnd ? lastEnd : a) + delta, (h < lastEnd ? lastEnd : h) + delta, sel.goalCol(i));
      continue;
    }
    let from = editFrom;
    let to = editTo;
    let anchor = editAnchor;
    let head = editHead;
    if (from < lastEnd) {
      // An earlier range's edit already consumed part of this one (e.g. two cursors in one word).
      from = lastEnd;
      if (to < from) to = from;
      anchor = head = from + editText.length;
    }
    if (from !== to || editText.length > 0) changes.add(from, to, editText);
    sels.add(anchor + delta, head + delta);
    delta += editText.length - (to - from);
    lastEnd = to;
  }
  return dispatchEdit(target, changes.finish(state.doc.length), sels.finish(sel.main), userEvent);
}

/** Maps the selection through line-prefix edits: cursors move with inserted text, but a range starting at a line start keeps that start. */
function mapLinePrefix(state: EditorState, cs: ChangeSet): SelectionSet {
  const doc = state.doc;
  const sel = state.selection;
  for (let i = 0; i < sel.count; i++) {
    const a = sel.anchor(i);
    const h = sel.head(i);
    if (a === h) {
      const p = cs.mapPos(h, 1);
      sels.add(p, p);
    } else {
      const atStart = (p: number) => doc.lineStart(doc.lineNumberAt(p)) === p;
      sels.add(cs.mapPos(a, atStart(a) ? -1 : 1), cs.mapPos(h, atStart(h) ? -1 : 1));
    }
  }
  return sels.finish(sel.main);
}

function unitWidth(state: EditorState): number {
  const unit = state.facet(EditorState.indentUnit);
  return unit === '\t' ? state.tabSize : unit.length;
}

// --- Typing --------------------------------------------------------------------------------------

export interface InsertTextArgs {
  readonly text: string;
}

/** Replaces every range with `text`. */
export const insertText: StateCommand<InsertTextArgs> = (target, args) => {
  if (!args) return false;
  const text = args.text;
  return editRanges(target, 'input.type', (state, i) => {
    const from = state.selection.from(i);
    edit(from, state.selection.to(i), text, from + text.length);
  });
};

export const insertNewline: StateCommand = (target) =>
  editRanges(target, 'input.newline', (state, i) => {
    const from = state.selection.from(i);
    edit(from, state.selection.to(i), '\n', from + 1);
  });

const BRACKET_PAIRS = '()[]{}';

/**
 * Smart indentation (§16): the indentation column of a line that would start at `pos`, from a
 * language (glyphpad/lang-lezer provides one from the syntax tree), or null to copy the current
 * line's. With `empty`, the new line holds nothing (the text after `pos` goes to a further line).
 * The first service that answers wins.
 */
export const indentService = Facet.define<(state: EditorState, pos: number, empty: boolean) => number | null>({ name: 'indentService' });

/**
 * Syntax-aware bracket matching (§16): for the bracket character at `pos`, its partner's position,
 * -1 when it has none, -2 when the syntax says it isn't a bracket (in a string or comment), or null
 * to fall back to a textual scan. glyphpad/lang-lezer provides one from the syntax tree.
 */
export const bracketMatcher = Facet.define<(state: EditorState, pos: number) => number | null>({ name: 'bracketMatcher' });

/** @cold The language's indentation column for a line starting at `pos`, or null. */
export function getIndentation(state: EditorState, pos: number, empty = false): number | null {
  const services = state.facet(indentService);
  for (let i = 0; i < services.length; i++) {
    const col = services[i]!(state, pos, empty);
    if (col !== null) return col;
  }
  return null;
}

/** @cold Whitespace for an indentation column: tabs then spaces when the unit is a tab, else spaces. */
export function indentString(state: EditorState, col: number): string {
  if (col <= 0) return '';
  if (state.facet(EditorState.indentUnit) !== '\t') return ' '.repeat(col);
  const tab = state.tabSize;
  return '\t'.repeat(Math.floor(col / tab)) + ' '.repeat(col % tab);
}

/**
 * Newline with indentation: the language's (`indentService`) when there is one, otherwise the
 * current line's. Between brackets, opens an indented line.
 */
export const insertNewlineAndIndent: StateCommand = (target) =>
  editRanges(target, 'input.newline', (state, i) => {
    const doc = state.doc;
    const from = state.selection.from(i);
    const to = state.selection.to(i);
    const line = doc.lineNumberAt(from);
    const start = doc.lineStart(line);
    // Whitespace after the cursor moves to the new line's indentation, not after it.
    let end = to;
    const lineEnd = doc.lineEnd(doc.lineNumberAt(to));
    while (end < lineEnd && (doc.charCodeAt(end) === 32 || doc.charCodeAt(end) === 9)) end++;
    const smart = state.facet(indentService).length > 0;
    const copied = doc.sliceString(start, start + Math.min(indentLength(doc, line), from - start));
    const before = from > 0 ? BRACKET_PAIRS.indexOf(String.fromCharCode(doc.charCodeAt(from - 1))) : -1;
    const after = end < doc.length ? doc.charCodeAt(end) : -1;
    if (before >= 0 && before % 2 === 0 && after === BRACKET_PAIRS.charCodeAt(before + 1)) {
      const innerCol = smart ? getIndentation(state, from, true) : null;
      const outerCol = smart ? getIndentation(state, end) : null;
      const inner = innerCol !== null ? indentString(state, innerCol) : copied + state.facet(EditorState.indentUnit);
      const outer = outerCol !== null ? indentString(state, outerCol) : copied;
      edit(from, end, '\n' + inner + '\n' + outer, from + 1 + inner.length);
    } else {
      const col = smart ? getIndentation(state, end, end >= lineEnd) : null;
      const indent = col !== null ? indentString(state, col) : copied;
      edit(from, smart ? end : to, '\n' + indent, from + 1 + indent.length);
    }
  });

/** Inserts a tab, or spaces to the next tab stop when the indent unit is spaces. */
export const insertTab: StateCommand = (target) =>
  editRanges(target, 'input.type', (state, i) => {
    const doc = state.doc;
    const from = state.selection.from(i);
    const unit = state.facet(EditorState.indentUnit);
    let text = '\t';
    if (unit !== '\t') {
      const col = columnAt(doc, doc.lineStart(doc.lineNumberAt(from)), from, state.tabSize);
      text = ' '.repeat(unit.length - (col % unit.length));
    }
    edit(from, state.selection.to(i), text, from + text.length);
  });

/** Tab: indents when a range spans text, otherwise inserts a tab. */
export const indentOrInsertTab: StateCommand = (target) => {
  const sel = target.state.selection;
  for (let i = 0; i < sel.count; i++) if (!sel.isEmpty(i)) return indentMore(target);
  return insertTab(target);
};

/** Adds one indent unit to every selected line (blank lines in multi-line blocks are skipped). */
export const indentMore: StateCommand = (target) => {
  const { state } = target;
  if (state.readOnly) return false;
  const doc = state.doc;
  const unit = state.facet(EditorState.indentUnit);
  const blocks = lineBlocks(doc, state.selection, false);
  for (let b = 0; b < blocks.length; b += 4) {
    const first = blocks[b]!;
    const last = blocks[b + 1]!;
    for (let line = first; line <= last; line++) {
      if (first === last || doc.lineLength(line) > 0) changes.add(doc.lineStart(line), doc.lineStart(line), unit);
    }
  }
  const cs = changes.finish(doc.length);
  return dispatchEdit(target, cs, mapLinePrefix(state, cs), 'command.editor.indentMore');
};

/** Removes up to one indent unit from every selected line. */
export const indentLess: StateCommand = (target) => {
  const { state } = target;
  if (state.readOnly) return false;
  const doc = state.doc;
  const width = unitWidth(state);
  const blocks = lineBlocks(doc, state.selection, false);
  for (let b = 0; b < blocks.length; b += 4) {
    for (let line = blocks[b]!; line <= blocks[b + 1]!; line++) {
      const start = doc.lineStart(line);
      if (doc.charCodeAt(start) === 9 && doc.lineLength(line) > 0) {
        changes.add(start, start + 1, '');
        continue;
      }
      let spaces = 0;
      while (spaces < doc.lineLength(line) && doc.charCodeAt(start + spaces) === 32) spaces++;
      const remove = spaces === 0 ? 0 : spaces % width || Math.min(width, spaces);
      if (remove > 0) changes.add(start, start + remove, '');
    }
  }
  const cs = changes.finish(doc.length);
  return dispatchEdit(target, cs, state.selection.map(cs), 'command.editor.indentLess');
};

// --- Deletion ------------------------------------------------------------------------------------

function deleteBy(userEvent: string, targetPos: (state: EditorState, head: number) => number): StateCommand {
  return (target) =>
    editRanges(target, userEvent, (state, i) => {
      const sel = state.selection;
      if (!sel.isEmpty(i)) {
        const from = sel.from(i);
        edit(from, sel.to(i), '', from);
        return;
      }
      const head = sel.head(i);
      const p = targetPos(state, head);
      if (p === head) return;
      const from = Math.min(p, head);
      edit(from, Math.max(p, head), '', from);
    });
}

/** Backspace. In leading spaces, deletes back to the previous indent stop. */
export const deleteCharBackward: StateCommand = deleteBy('delete.backward', (state, head) => {
  const doc = state.doc;
  if (head === 0) return 0;
  const start = doc.lineStart(doc.lineNumberAt(head));
  if (head > start && state.facet(EditorState.indentUnit) !== '\t') {
    let p = start;
    while (p < head && doc.charCodeAt(p) === 32) p++;
    if (p === head) {
      const width = unitWidth(state);
      return head - ((head - start) % width || Math.min(width, head - start));
    }
  }
  return prevCluster(doc, head);
});

export const deleteCharForward: StateCommand = deleteBy('delete.forward', (state, head) => nextCluster(state.doc, head));

export const deleteWordBackward: StateCommand = deleteBy('delete.word.backward', (state, head) =>
  wordLeft(state.doc, head, state.facet(EditorState.wordChars)),
);

export const deleteWordForward: StateCommand = deleteBy('delete.word.forward', (state, head) =>
  wordRight(state.doc, head, state.facet(EditorState.wordChars)),
);

/** Deletes to the line start; at the line start, joins with the previous line. */
export const deleteToLineStart: StateCommand = deleteBy('delete.line.backward', (state, head) => {
  const start = state.doc.lineStart(state.doc.lineNumberAt(head));
  return start === head ? Math.max(0, head - 1) : start;
});

/** Deletes to the line end; at the line end, joins with the next line. */
export const deleteToLineEnd: StateCommand = deleteBy('delete.line.forward', (state, head) => {
  const end = state.doc.lineEnd(state.doc.lineNumberAt(head));
  return end === head ? Math.min(state.doc.length, head + 1) : end;
});

/** Deletes every selected line; the cursor keeps its offset on the line that takes its place. */
export const deleteLine: StateCommand = (target) => {
  const { state } = target;
  if (state.readOnly) return false;
  const doc = state.doc;
  const sel = state.selection;
  const blocks = lineBlocks(doc, sel, true);
  let removed = 0;
  for (let b = 0; b < blocks.length; b += 4) {
    const first = blocks[b]!;
    const last = blocks[b + 1]!;
    const head = sel.head(blocks[b + 2]!);
    const offset = head - doc.lineStart(doc.lineNumberAt(head));
    let from: number;
    let to: number;
    let cursor: number;
    if (last + 1 < doc.lineCount) {
      from = doc.lineStart(first);
      to = doc.lineStart(last + 1);
      cursor = from + Math.min(offset, doc.lineLength(last + 1));
    } else if (first > 0) {
      from = doc.lineEnd(first - 1);
      to = doc.length;
      cursor = doc.lineStart(first - 1) + Math.min(offset, doc.lineLength(first - 1));
    } else {
      from = 0;
      to = doc.length;
      cursor = 0;
    }
    changes.add(from, to, '');
    sels.add(cursor - removed);
    removed += to - from;
  }
  return dispatchEdit(target, changes.finish(doc.length), sels.finish(), 'command.editor.deleteLine');
};

// --- Lines ---------------------------------------------------------------------------------------

function copyLines(id: string, down: boolean): StateCommand {
  return (target) => {
    const { state } = target;
    if (state.readOnly) return false;
    const doc = state.doc;
    const sel = state.selection;
    const blocks = lineBlocks(doc, sel, false);
    let delta = 0;
    for (let b = 0; b < blocks.length; b += 4) {
      const start = doc.lineStart(blocks[b]!);
      const end = doc.lineEnd(blocks[b + 1]!);
      const text = doc.sliceString(start, end);
      if (down) changes.add(end, end, '\n' + text);
      else changes.add(start, start, text + '\n');
      const shift = down ? delta + text.length + 1 : delta;
      for (let i = blocks[b + 2]!; i <= blocks[b + 3]!; i++) sels.add(sel.anchor(i) + shift, sel.head(i) + shift);
      delta += text.length + 1;
    }
    return dispatchEdit(target, changes.finish(doc.length), sels.finish(sel.main), `command.${id}`);
  };
}

/** Duplicates the selected lines below; the selection moves to the copy. */
export const copyLineDown = copyLines('editor.copyLineDown', true);
/** Duplicates the selected lines above; the selection stays on the upper copy. */
export const copyLineUp = copyLines('editor.copyLineUp', false);
export const duplicateLine = copyLines('editor.duplicateLine', true);

function moveLines(id: string, down: boolean): StateCommand {
  return (target) => {
    const { state } = target;
    if (state.readOnly) return false;
    const doc = state.doc;
    const sel = state.selection;
    const blocks = lineBlocks(doc, sel, true);
    if (!down && blocks[0] === 0) return false;
    if (down && blocks[blocks.length - 3] === doc.lineCount - 1) return false;
    for (let b = 0; b < blocks.length; b += 4) {
      const first = blocks[b]!;
      const last = blocks[b + 1]!;
      const text = doc.sliceString(doc.lineStart(first), doc.lineEnd(last));
      let shift: number;
      if (down) {
        const next = doc.sliceString(doc.lineStart(last + 1), doc.lineEnd(last + 1));
        changes.add(doc.lineStart(first), doc.lineEnd(last + 1), next + '\n' + text);
        shift = next.length + 1;
      } else {
        const prev = doc.sliceString(doc.lineStart(first - 1), doc.lineEnd(first - 1));
        changes.add(doc.lineStart(first - 1), doc.lineEnd(last), text + '\n' + prev);
        shift = -(prev.length + 1);
      }
      // A range ending at the start of the line after the block follows it; when that line was the
      // last one, there's no line start left there, so it clamps to the end (moves keep the length).
      const len = doc.length;
      for (let i = blocks[b + 2]!; i <= blocks[b + 3]!; i++) sels.add(Math.min(len, sel.anchor(i) + shift), Math.min(len, sel.head(i) + shift));
    }
    return dispatchEdit(target, changes.finish(doc.length), sels.finish(sel.main), `command.${id}`);
  };
}

export const moveLineUp = moveLines('editor.moveLineUp', false);
export const moveLineDown = moveLines('editor.moveLineDown', true);

function lineBlockCommand(id: string, newSelection: 'map' | 'prefix' | 'keep', build: (state: EditorState, first: number, last: number) => void): StateCommand {
  return (target) => {
    const { state } = target;
    if (state.readOnly) return false;
    const blocks = lineBlocks(state.doc, state.selection, false);
    for (let b = 0; b < blocks.length; b += 4) build(state, blocks[b]!, blocks[b + 1]!);
    const cs = changes.finish(state.doc.length);
    if (cs.empty) return false;
    const sel = newSelection === 'keep' ? state.selection : newSelection === 'prefix' ? mapLinePrefix(state, cs) : state.selection.map(cs);
    return dispatchEdit(target, cs, sel, `command.${id}`);
  };
}

/** Opens a line below the selected lines, with the last line's indentation. */
export const insertLineAfter: StateCommand = (target) => {
  const { state } = target;
  if (state.readOnly) return false;
  const doc = state.doc;
  const blocks = lineBlocks(doc, state.selection, false);
  let delta = 0;
  for (let b = 0; b < blocks.length; b += 4) {
    const last = blocks[b + 1]!;
    const end = doc.lineEnd(last);
    const indent = doc.sliceString(doc.lineStart(last), doc.lineStart(last) + indentLength(doc, last));
    changes.add(end, end, '\n' + indent);
    delta += indent.length + 1;
    sels.add(end + delta);
  }
  return dispatchEdit(target, changes.finish(doc.length), sels.finish(), 'input.newline');
};

/** Opens a line above the selected lines, with the first line's indentation. */
export const insertLineBefore: StateCommand = (target) => {
  const { state } = target;
  if (state.readOnly) return false;
  const doc = state.doc;
  const blocks = lineBlocks(doc, state.selection, false);
  let delta = 0;
  for (let b = 0; b < blocks.length; b += 4) {
    const first = blocks[b]!;
    const start = doc.lineStart(first);
    const indent = doc.sliceString(start, start + indentLength(doc, first));
    changes.add(start, start, indent + '\n');
    sels.add(start + delta + indent.length);
    delta += indent.length + 1;
  }
  return dispatchEdit(target, changes.finish(doc.length), sels.finish(), 'input.newline');
};

/** Toggles the line comment token on the selected lines, at their common indentation. */
export const toggleLineComment: StateCommand = (target) => {
  const token = target.state.facet(commentTokens).line;
  if (!token) return false;
  return lineBlockCommand('editor.toggleLineComment', 'prefix', (state, first, last) => {
    const doc = state.doc;
    let blankOnly = true;
    for (let line = first; line <= last; line++) if (indentLength(doc, line) < doc.lineLength(line)) blankOnly = false;
    const counts = (line: number) => blankOnly || indentLength(doc, line) < doc.lineLength(line);
    let commented = true;
    let minIndent = Infinity;
    for (let line = first; line <= last; line++) {
      if (!counts(line)) continue;
      const at = doc.lineStart(line) + indentLength(doc, line);
      if (doc.sliceString(at, Math.min(doc.length, at + token.length)) !== token) commented = false;
      minIndent = Math.min(minIndent, indentLength(doc, line));
    }
    for (let line = first; line <= last; line++) {
      if (!counts(line)) continue;
      const start = doc.lineStart(line);
      if (commented) {
        const at = start + indentLength(doc, line);
        const space = at + token.length < doc.length && doc.charCodeAt(at + token.length) === 32 ? 1 : 0;
        changes.add(at, at + token.length + space, '');
      } else {
        changes.add(start + minIndent, start + minIndent, token + ' ');
      }
    }
  })(target);
};

/** Joins each selected line (or the cursor line) with the next, separated by one space. */
export const joinLines: StateCommand = (target) => {
  const { state } = target;
  if (state.readOnly) return false;
  const doc = state.doc;
  const sel = state.selection;
  const blocks = lineBlocks(doc, sel, false);
  for (let b = 0; b < blocks.length; b += 4) {
    const first = blocks[b]!;
    const last = Math.max(blocks[b + 1]!, first + 1);
    if (last >= doc.lineCount) continue;
    for (let line = first; line < last; line++) {
      const end = doc.lineEnd(line);
      const ws = indentLength(doc, line + 1);
      const nextBlank = ws === doc.lineLength(line + 1);
      const space = nextBlank || doc.lineLength(line) === 0 || doc.charCodeAt(end - 1) === 32 ? '' : ' ';
      changes.add(end, doc.lineStart(line + 1) + ws, space);
    }
  }
  const cs = changes.finish(doc.length);
  if (cs.empty) return false;
  for (let i = 0; i < sel.count; i++) {
    if (sel.isEmpty(i)) {
      const p = cs.mapPos(doc.lineEnd(doc.lineNumberAt(sel.head(i))), -1);
      sels.add(p);
    } else {
      sels.add(cs.mapPos(sel.anchor(i), sel.anchor(i) < sel.head(i) ? 1 : -1), cs.mapPos(sel.head(i), sel.anchor(i) < sel.head(i) ? -1 : 1));
    }
  }
  return dispatchEdit(target, cs, sels.finish(sel.main), 'command.editor.joinLines');
};

/** Sorts the lines of each multi-line block (code-unit order). */
export const sortLines: StateCommand = lineBlockCommand('editor.sortLines', 'keep', (state, first, last) => {
  if (first === last) return;
  const doc = state.doc;
  const lines: string[] = [];
  for (let line = first; line <= last; line++) lines.push(doc.sliceString(doc.lineStart(line), doc.lineEnd(line)));
  const sorted = lines.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.every((l, i) => l === lines[i])) return;
  changes.add(doc.lineStart(first), doc.lineEnd(last), sorted.join('\n'));
});

/** Removes trailing spaces and tabs from every line of the document. */
export const trimTrailingWhitespace: StateCommand = (target) => {
  const { state } = target;
  if (state.readOnly) return false;
  const doc = state.doc;
  for (let line = 0; line < doc.lineCount; line++) {
    const start = doc.lineStart(line);
    const end = doc.lineEnd(line);
    let p = end;
    while (p > start && (doc.charCodeAt(p - 1) === 32 || doc.charCodeAt(p - 1) === 9)) p--;
    if (p < end) changes.add(p, end, '');
  }
  const cs = changes.finish(doc.length);
  return dispatchEdit(target, cs, state.selection.map(cs), 'command.editor.trimTrailingWhitespace');
};

// --- Characters and case -------------------------------------------------------------------------

/** Swaps the characters around each cursor (at a line end, the two before it). */
export const transposeChars: StateCommand = (target) =>
  editRanges(target, 'command.editor.transposeChars', (state, i) => {
    const sel = state.selection;
    if (!sel.isEmpty(i)) return;
    const doc = state.doc;
    let pos = sel.head(i);
    const line = doc.lineNumberAt(pos);
    const start = doc.lineStart(line);
    if (pos === start) return;
    if (pos === doc.lineEnd(line)) pos = prevCluster(doc, pos);
    if (pos === start) return;
    const a = prevCluster(doc, pos);
    const b = nextCluster(doc, pos);
    edit(a, b, doc.sliceString(pos, b) + doc.sliceString(a, pos), b);
  });

function changeCase(id: string, upper: boolean): StateCommand {
  return (target) =>
    editRanges(target, `command.${id}`, (state, i) => {
      const sel = state.selection;
      const doc = state.doc;
      let from = sel.from(i);
      let to = sel.to(i);
      if (from === to) {
        if (!wordAt(doc, from, state.facet(EditorState.wordChars), word)) return;
        from = word[0]!;
        to = word[1]!;
      }
      const text = doc.sliceString(from, to);
      const next = upper ? text.toUpperCase() : text.toLowerCase();
      if (next === text) return;
      if (sel.isEmpty(i)) {
        const p = Math.min(sel.head(i), from + next.length);
        edit(from, to, next, p);
      } else if (sel.anchor(i) <= sel.head(i)) edit(from, to, next, from, from + next.length);
      else edit(from, to, next, from + next.length, from);
    });
}

export const upperCase = changeCase('editor.upperCase', true);
export const lowerCase = changeCase('editor.lowerCase', false);
