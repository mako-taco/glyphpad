import type { EditorState } from '../state/transaction.js';
import { commands, type AnyStateCommand, type CommandInfo, type CommandCategory, type CommandTarget } from './command.js';
import * as edit from './editing.js';
import { redo, redoDepth, redoSelection, redoSelectionDepth, undo, undoDepth, undoSelection, undoSelectionDepth } from './history.js';
import * as box from './box.js';
import * as sel from './selection.js';

// Built-in command catalog (plan §10.1): headless commands with stable `editor.*` ids. View
// commands (scrolling, pages, clipboard, find, folding) join in later milestones.

const writable = (state: EditorState) => !state.readOnly;
const multiCursor = (state: EditorState) => state.selection.count > 1;

function info(
  id: string,
  title: string,
  category: CommandCategory,
  run: AnyStateCommand,
  isEnabled?: (state: EditorState) => boolean,
): CommandInfo {
  return isEnabled ? { id: `editor.${id}`, title, category, run, isEnabled } : { id: `editor.${id}`, title, category, run };
}

export const builtinCommands: readonly CommandInfo[] = [
  // Selection
  info('selectAll', 'Select All', 'selection', sel.selectAll),
  info('selectLine', 'Expand Line Selection', 'selection', sel.selectLine),
  info('selectWord', 'Select Word', 'selection', sel.selectWord),
  info('collapseSelection', 'Collapse Selection', 'selection', sel.collapseSelection),
  info('clearSecondaryCursors', 'Remove Secondary Cursors', 'selection', sel.clearSecondaryCursors, multiCursor),
  info('addCursorAbove', 'Add Cursor Above', 'selection', sel.addCursorAbove),
  info('addCursorBelow', 'Add Cursor Below', 'selection', sel.addCursorBelow),
  info('splitSelectionIntoLines', 'Split Selection into Lines', 'selection', sel.splitSelectionIntoLines),
  info('selectNextOccurrence', 'Add Selection to Next Find Match', 'selection', sel.selectNextOccurrence),
  info('selectAllOccurrences', 'Select All Occurrences', 'selection', sel.selectAllOccurrences),
  info('skipOccurrence', 'Move Last Selection to Next Find Match', 'selection', sel.skipOccurrence),
  info('addCursorsToLineEnds', 'Add Cursors to Line Ends', 'selection', sel.addCursorsToLineEnds),
  info('boxSelectUp', 'Column Select Up', 'selection', box.boxSelectUp),
  info('boxSelectDown', 'Column Select Down', 'selection', box.boxSelectDown),
  info('boxSelectLeft', 'Column Select Left', 'selection', box.boxSelectLeft),
  info('boxSelectRight', 'Column Select Right', 'selection', box.boxSelectRight),
  info('undoSelection', 'Cursor Undo', 'selection', undoSelection, (s) => undoSelectionDepth(s) > 0),
  info('redoSelection', 'Cursor Redo', 'selection', redoSelection, (s) => redoSelectionDepth(s) > 0),

  // Cursor motion
  info('cursorMove', 'Move Cursor', 'cursor', sel.cursorMove),
  info('cursorCharLeft', 'Cursor Left', 'cursor', sel.cursorCharLeft),
  info('cursorCharRight', 'Cursor Right', 'cursor', sel.cursorCharRight),
  info('cursorWordLeft', 'Cursor Word Left', 'cursor', sel.cursorWordLeft),
  info('cursorWordRight', 'Cursor Word Right', 'cursor', sel.cursorWordRight),
  info('cursorLineUp', 'Cursor Up', 'cursor', sel.cursorLineUp),
  info('cursorLineDown', 'Cursor Down', 'cursor', sel.cursorLineDown),
  info('cursorLineStart', 'Cursor Home', 'cursor', sel.cursorLineStart),
  info('cursorLineStartHard', 'Cursor Line Start', 'cursor', sel.cursorLineStartHard),
  info('cursorLineEnd', 'Cursor End', 'cursor', sel.cursorLineEnd),
  info('cursorDocStart', 'Cursor Top', 'cursor', sel.cursorDocStart),
  info('cursorDocEnd', 'Cursor Bottom', 'cursor', sel.cursorDocEnd),
  info('cursorMatchingBracket', 'Go to Bracket', 'cursor', sel.cursorMatchingBracket),
  info('selectCharLeft', 'Select Left', 'cursor', sel.selectCharLeft),
  info('selectCharRight', 'Select Right', 'cursor', sel.selectCharRight),
  info('selectWordLeft', 'Select Word Left', 'cursor', sel.selectWordLeft),
  info('selectWordRight', 'Select Word Right', 'cursor', sel.selectWordRight),
  info('selectLineUp', 'Select Up', 'cursor', sel.selectLineUp),
  info('selectLineDown', 'Select Down', 'cursor', sel.selectLineDown),
  info('selectLineStart', 'Select Home', 'cursor', sel.selectLineStart),
  info('selectLineStartHard', 'Select to Line Start', 'cursor', sel.selectLineStartHard),
  info('selectLineEnd', 'Select End', 'cursor', sel.selectLineEnd),
  info('selectDocStart', 'Select to Top', 'cursor', sel.selectDocStart),
  info('selectDocEnd', 'Select to Bottom', 'cursor', sel.selectDocEnd),
  info('selectMatchingBracket', 'Select to Bracket', 'cursor', sel.selectMatchingBracket),

  // Editing
  info('insertText', 'Insert Text', 'edit', edit.insertText, writable),
  info('insertNewline', 'Insert Newline', 'edit', edit.insertNewline, writable),
  info('insertNewlineAndIndent', 'Insert Newline and Indent', 'edit', edit.insertNewlineAndIndent, writable),
  info('insertLineAfter', 'Insert Line Below', 'edit', edit.insertLineAfter, writable),
  info('insertLineBefore', 'Insert Line Above', 'edit', edit.insertLineBefore, writable),
  info('insertTab', 'Insert Tab', 'edit', edit.insertTab, writable),
  info('indentOrInsertTab', 'Tab', 'edit', edit.indentOrInsertTab, writable),
  info('indentMore', 'Indent Line', 'edit', edit.indentMore, writable),
  info('indentLess', 'Outdent Line', 'edit', edit.indentLess, writable),
  info('deleteCharBackward', 'Delete Left', 'edit', edit.deleteCharBackward, writable),
  info('deleteCharForward', 'Delete Right', 'edit', edit.deleteCharForward, writable),
  info('deleteWordBackward', 'Delete Word Left', 'edit', edit.deleteWordBackward, writable),
  info('deleteWordForward', 'Delete Word Right', 'edit', edit.deleteWordForward, writable),
  info('deleteToLineStart', 'Delete All Left', 'edit', edit.deleteToLineStart, writable),
  info('deleteToLineEnd', 'Delete All Right', 'edit', edit.deleteToLineEnd, writable),
  info('deleteLine', 'Delete Line', 'edit', edit.deleteLine, writable),
  info('duplicateLine', 'Duplicate Line', 'edit', edit.duplicateLine, writable),
  info('copyLineUp', 'Copy Line Up', 'edit', edit.copyLineUp, writable),
  info('copyLineDown', 'Copy Line Down', 'edit', edit.copyLineDown, writable),
  info('moveLineUp', 'Move Line Up', 'edit', edit.moveLineUp, writable),
  info('moveLineDown', 'Move Line Down', 'edit', edit.moveLineDown, writable),
  info('toggleLineComment', 'Toggle Line Comment', 'edit', edit.toggleLineComment, (s) => writable(s) && !!s.facet(edit.commentTokens).line),
  info('transposeChars', 'Transpose Characters', 'edit', edit.transposeChars, writable),
  info('joinLines', 'Join Lines', 'edit', edit.joinLines, writable),
  info('sortLines', 'Sort Lines Ascending', 'edit', edit.sortLines, writable),
  info('upperCase', 'Transform to Uppercase', 'edit', edit.upperCase, writable),
  info('lowerCase', 'Transform to Lowercase', 'edit', edit.lowerCase, writable),
  info('trimTrailingWhitespace', 'Trim Trailing Whitespace', 'edit', edit.trimTrailingWhitespace, writable),

  // History
  info('undo', 'Undo', 'history', undo, (s) => writable(s) && undoDepth(s) > 0),
  info('redo', 'Redo', 'history', redo, (s) => writable(s) && redoDepth(s) > 0),
];

const builtinById = new Map(builtinCommands.map((c) => [c.id, c]));

/** The command registered for `id`: `commands` facet registrations first, then built-ins. */
export function getCommand(state: EditorState, id: string): CommandInfo | undefined {
  return state.facet(commands).get(id) ?? builtinById.get(id);
}

/** Every command available in `state`, registrations overriding built-ins. Cold. */
export function listCommands(state: EditorState): CommandInfo[] {
  const out = new Map(builtinById);
  for (const [id, c] of state.facet(commands)) out.set(id, c);
  return [...out.values()];
}

export function isCommandEnabled(state: EditorState, id: string): boolean {
  const c = getCommand(state, id);
  return !!c && (!c.isEnabled || c.isEnabled(state));
}

/** Runs a command by id; false when it's unknown, disabled or didn't apply. */
export function runCommand(target: CommandTarget, id: string, args?: unknown): boolean {
  const c = getCommand(target.state, id);
  if (!c || (c.isEnabled && !c.isEnabled(target.state))) return false;
  return c.run(target, args);
}
