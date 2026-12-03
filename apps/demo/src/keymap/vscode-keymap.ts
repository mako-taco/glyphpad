import type { Binding } from '../../../../packages/keys/src/index.js';

// VS Code default bindings for editing and navigation (first pass, plan §12), as
// keybindings.json-compatible data. Every command is a public id (`editor.*` from glyphpad, `demo.*`
// registered by the demo); the audit test checks that, and that every public command is bound
// here or listed in `unboundCommands` with a reason.

const T = 'editorTextFocus';
const W = 'editorTextFocus && !readOnly';

function b(key: Binding['key'], command: string, when?: string, args?: unknown): Binding {
  return { key, command, ...(when ? { when } : {}), ...(args !== undefined ? { args } : {}) };
}

/** Motion with its `select*` twin on shift. */
function motion(key: string | { mac: string; default: string }, name: string): Binding[] {
  const shifted = typeof key === 'string' ? `shift+${key}` : { mac: `shift+${key.mac}`, default: `shift+${key.default}` };
  return [b(key, `editor.cursor${name}`, T), b(shifted, `editor.select${name}`, T)];
}

export const vscodeKeymap: readonly Binding[] = [
  // Cursor motion and selection
  ...motion('left', 'CharLeft'),
  ...motion('right', 'CharRight'),
  ...motion('up', 'LineUp'),
  ...motion('down', 'LineDown'),
  ...motion({ mac: 'alt+left', default: 'ctrl+left' }, 'WordLeft'),
  ...motion({ mac: 'alt+right', default: 'ctrl+right' }, 'WordRight'),
  ...motion('home', 'LineStart'),
  ...motion('end', 'LineEnd'),
  b({ mac: 'cmd+left' }, 'editor.cursorLineStart', T),
  b({ mac: 'shift+cmd+left' }, 'editor.selectLineStart', T),
  b({ mac: 'cmd+right' }, 'editor.cursorLineEnd', T),
  b({ mac: 'shift+cmd+right' }, 'editor.selectLineEnd', T),
  ...motion({ mac: 'cmd+up', default: 'ctrl+home' }, 'DocStart'),
  ...motion({ mac: 'cmd+down', default: 'ctrl+end' }, 'DocEnd'),
  b('pageup', 'editor.cursorPageUp', T),
  b('pagedown', 'editor.cursorPageDown', T),
  b('shift+pageup', 'editor.selectPageUp', T),
  b('shift+pagedown', 'editor.selectPageDown', T),
  b({ mac: 'cmd+home' }, 'editor.cursorDocStart', T),
  b({ mac: 'cmd+end' }, 'editor.cursorDocEnd', T),
  b('mod+shift+\\', 'editor.cursorMatchingBracket', T),

  // Scrolling
  b({ mac: 'ctrl+pageup', default: 'ctrl+up' }, 'editor.scrollLineUp', T),
  b({ mac: 'ctrl+pagedown', default: 'ctrl+down' }, 'editor.scrollLineDown', T),
  b({ mac: 'cmd+pageup', default: 'alt+pageup' }, 'editor.scrollPageUp', T),
  b({ mac: 'cmd+pagedown', default: 'alt+pagedown' }, 'editor.scrollPageDown', T),

  // Multiple cursors and selection
  b('mod+a', 'editor.selectAll', T),
  b('mod+l', 'editor.selectLine', T),
  b('mod+d', 'editor.selectNextOccurrence', T),
  b('mod+shift+l', 'editor.selectAllOccurrences', T),
  b('mod+f2', 'editor.selectAllOccurrences', T),
  b('mod+k mod+d', 'editor.skipOccurrence', T),
  b({ mac: 'alt+cmd+up', linux: 'shift+alt+up', default: 'ctrl+alt+up' }, 'editor.addCursorAbove', T),
  b({ mac: 'alt+cmd+down', linux: 'shift+alt+down', default: 'ctrl+alt+down' }, 'editor.addCursorBelow', T),
  b('shift+alt+i', 'editor.addCursorsToLineEnds', T),
  // Box selection. On Linux, Ctrl+Shift+Alt+Up/Down is Copy Line, so only the mouse and the
  // horizontal and page keys reach it there (as in VS Code).
  b({ mac: 'shift+alt+cmd+up', win: 'ctrl+shift+alt+up' }, 'editor.boxSelectUp', T),
  b({ mac: 'shift+alt+cmd+down', win: 'ctrl+shift+alt+down' }, 'editor.boxSelectDown', T),
  b({ mac: 'shift+alt+cmd+left', default: 'ctrl+shift+alt+left' }, 'editor.boxSelectLeft', T),
  b({ mac: 'shift+alt+cmd+right', default: 'ctrl+shift+alt+right' }, 'editor.boxSelectRight', T),
  b({ mac: 'shift+alt+cmd+pageup', default: 'ctrl+shift+alt+pageup' }, 'editor.boxSelectPageUp', T),
  b({ mac: 'shift+alt+cmd+pagedown', default: 'ctrl+shift+alt+pagedown' }, 'editor.boxSelectPageDown', T),
  // Smart select (syntax tree, M7).
  b({ mac: 'ctrl+shift+cmd+right', default: 'shift+alt+right' }, 'editor.expandSelection', T),
  b({ mac: 'ctrl+shift+cmd+left', default: 'shift+alt+left' }, 'editor.shrinkSelection', T),
  b('mod+u', 'editor.undoSelection', T),
  b('mod+shift+u', 'editor.redoSelection', T),
  b('escape', 'editor.cancel', T),

  // Editing
  b('enter', 'editor.insertNewlineAndIndent', W),
  b('mod+enter', 'editor.insertLineAfter', W),
  b('mod+shift+enter', 'editor.insertLineBefore', W),
  b('tab', 'editor.indentOrInsertTab', `${W} && !tabFocusMode`),
  b('shift+tab', 'editor.indentLess', `${W} && !tabFocusMode`),
  b({ mac: 'ctrl+shift+m', default: 'ctrl+m' }, 'editor.toggleTabFocusMode'),
  b('backspace', 'editor.deleteCharBackward', W),
  b('shift+backspace', 'editor.deleteCharBackward', W),
  b('delete', 'editor.deleteCharForward', W),
  b({ mac: 'alt+backspace', default: 'ctrl+backspace' }, 'editor.deleteWordBackward', W),
  b({ mac: 'alt+delete', default: 'ctrl+delete' }, 'editor.deleteWordForward', W),
  b({ mac: 'cmd+backspace' }, 'editor.deleteToLineStart', W),
  b({ mac: 'cmd+delete' }, 'editor.deleteToLineEnd', W),
  b('mod+shift+k', 'editor.deleteLine', W),
  b('alt+up', 'editor.moveLineUp', W),
  b('alt+down', 'editor.moveLineDown', W),
  b({ linux: 'ctrl+shift+alt+up', default: 'shift+alt+up' }, 'editor.copyLineUp', W),
  b({ linux: 'ctrl+shift+alt+down', default: 'shift+alt+down' }, 'editor.copyLineDown', W),
  b('mod+]', 'editor.indentMore', W),
  b('mod+[', 'editor.indentLess', W),
  b('mod+/', 'editor.toggleLineComment', W),
  b('mod+k mod+c', 'editor.toggleLineComment', W),
  b('mod+k mod+x', 'editor.trimTrailingWhitespace', W),
  b({ mac: 'ctrl+t' }, 'editor.transposeChars', W),
  b({ mac: 'ctrl+j' }, 'editor.joinLines', W),

  // History
  b('mod+z', 'editor.undo', W),
  b({ mac: 'shift+cmd+z', default: 'ctrl+y' }, 'editor.redo', W),
  b({ linux: 'ctrl+shift+z' }, 'editor.redo', W),

  // Folding (glyphpad/fold)
  b({ mac: 'alt+cmd+[', default: 'ctrl+shift+[' }, 'fold.fold', W),
  b({ mac: 'alt+cmd+]', default: 'ctrl+shift+]' }, 'fold.unfold', W),
  b('mod+k mod+l', 'fold.toggle', W),
  b('mod+k mod+0', 'fold.foldAll', W),
  b('mod+k mod+j', 'fold.unfoldAll', W),
  b('mod+k mod+2', 'fold.foldLevel2', W),
  b('mod+k mod+3', 'fold.foldLevel3', W),

  // Search (glyphpad/search): the panel's inputs publish searchInputFocus
  b('mod+f', 'search.openPanel'),
  b({ mac: 'alt+cmd+f', default: 'ctrl+h' }, 'search.openPanel'),
  b('escape', 'search.closePanel', 'searchPanelOpen'),
  b('enter', 'search.findNext', 'searchInputFocus'),
  b('shift+enter', 'search.findPrevious', 'searchInputFocus'),
  b('f3', 'search.findNext', 'searchPanelOpen'),
  b('shift+f3', 'search.findPrevious', 'searchPanelOpen'),
  b({ mac: 'cmd+g' }, 'search.findNext', 'searchPanelOpen'),
  b({ mac: 'shift+cmd+g' }, 'search.findPrevious', 'searchPanelOpen'),
  b('alt+enter', 'search.selectMatches', 'searchInputFocus'),
  b('mod+shift+1', 'search.replaceNext', 'searchInputFocus'),
  b('mod+alt+enter', 'search.replaceAll', 'searchInputFocus'),
  b({ mac: 'alt+cmd+c', default: 'alt+c' }, 'search.toggleCaseSensitive', 'searchPanelOpen'),
  b({ mac: 'alt+cmd+w', default: 'alt+w' }, 'search.toggleWholeWord', 'searchPanelOpen'),
  b({ mac: 'alt+cmd+r', default: 'alt+r' }, 'search.toggleRegexp', 'searchPanelOpen'),
  b({ mac: 'alt+cmd+l', default: 'alt+l' }, 'search.toggleInSelection', 'searchPanelOpen'),

  // Zoom (font size)
  b('mod+=', 'editor.zoomIn'),
  b('mod+-', 'editor.zoomOut'),
  b('mod+0', 'editor.zoomReset'),

  // Language server (@glyphpad/lsp; registered when a document has a server)
  b('f12', 'lsp.goToDefinition', T),
  // Demo shell
  b('mod+shift+p', 'demo.showCommands'),
  b('f1', 'demo.showCommands'),
  b('mod+k mod+s', 'demo.openKeybindings'),
];

/** Public commands deliberately left unbound, each with the reason (the audit checks this list). */
export const unboundCommands: Readonly<Record<string, string>> = {
  'editor.copy': 'native copy event (synchronous clipboard access; the key is the platform’s)',
  'editor.cut': 'native cut event',
  'editor.paste': 'native paste event',
  'editor.copyLine': 'copy with an empty selection is already line-wise',
  'editor.cutLine': 'cut with an empty selection is already line-wise',
  'editor.type': 'takes text arguments; typing arrives as input events',
  'editor.insertText': 'raw insertion with arguments, for programmatic use',
  'editor.insertNewline': 'Enter is bound to insertNewlineAndIndent',
  'editor.insertTab': 'Tab is bound to indentOrInsertTab',
  'editor.cursorMove': 'parameterized motion for binding layers (vim counts), no VS Code default',
  'editor.scrollToLine': 'takes a line argument',
  'editor.revealCursor': 'palette only',
  'editor.focus': 'host API',
  'editor.blur': 'host API',
  'editor.cursorLineStartHard': 'palette only (Home is smart Home)',
  'editor.selectLineStartHard': 'palette only',
  'editor.selectWord': 'no VS Code default; double-click selects a word',
  'editor.splitSelectionIntoLines': 'palette only (Shift+Alt+I is addCursorsToLineEnds, as in VS Code)',
  'editor.collapseSelection': 'reached through editor.cancel (Escape)',
  'editor.clearSecondaryCursors': 'reached through editor.cancel (Escape)',
  'editor.selectMatchingBracket': 'palette only',
  'editor.duplicateLine': 'palette only (VS Code has no default)',
  'editor.sortLines': 'palette only',
  'editor.upperCase': 'palette only',
  'editor.lowerCase': 'palette only',
  'editor.cursorTopOfViewport': 'palette only (vim H)',
  'editor.cursorMiddleOfViewport': 'palette only (vim M)',
  'editor.cursorBottomOfViewport': 'palette only (vim L)',
  'editor.selectTopOfViewport': 'palette only',
  'editor.selectMiddleOfViewport': 'palette only',
  'editor.selectBottomOfViewport': 'palette only',
  'brackets.deleteBracketPair': 'Backspace runs it through closeBrackets’ beforeinput hook',
};
