import { describe, expect, it } from 'vitest';
import {
  addCursorAbove,
  addCursorBelow,
  builtinCommands,
  clearSecondaryCursors,
  collapseSelection,
  commands,
  commentTokens,
  copyLineDown,
  copyLineUp,
  cursorCharLeft,
  cursorCharRight,
  cursorDocEnd,
  cursorDocStart,
  cursorLineDown,
  cursorLineEnd,
  cursorLineStart,
  cursorLineStartHard,
  cursorLineUp,
  cursorMatchingBracket,
  cursorMove,
  cursorWordLeft,
  cursorWordRight,
  deleteCharBackward,
  deleteCharForward,
  deleteLine,
  deleteToLineEnd,
  deleteToLineStart,
  deleteWordBackward,
  deleteWordForward,
  EditorState,
  getCommand,
  history,
  indentLess,
  indentMore,
  indentOrInsertTab,
  insertLineAfter,
  insertLineBefore,
  insertNewline,
  insertNewlineAndIndent,
  insertTab,
  insertText,
  isCommandEnabled,
  joinLines,
  listCommands,
  lowerCase,
  moveLineDown,
  moveLineUp,
  runCommand,
  selectAll,
  selectAllOccurrences,
  selectCharLeft,
  selectCharRight,
  selectDocEnd,
  selectLine,
  selectLineDown,
  selectLineEnd,
  selectLineStart,
  selectLineUp,
  selectNextOccurrence,
  selectWord,
  selectWordLeft,
  selectWordRight,
  sortLines,
  splitSelectionIntoLines,
  toggleLineComment,
  transposeChars,
  trimTrailingWhitespace,
  Transaction,
  upperCase,
} from '../src/index.js';
import { format, fx, parse, run } from './fixture.js';

describe('fixture notation', () => {
  it('round-trips cursors, forward and backward ranges and the main marker', () => {
    for (const t of ['|', 'ab|c', '^ab|c', '|ab^c', 'a|b|c', '^a|b|c', 'a‖b|c', '^ab‖ |c']) expect(format(parse(t))).toBe(t);
  });
});

describe('cursor motion', () => {
  it('moves by character, collapsing ranges, and returns false at the edges', () => {
    fx(cursorCharLeft, 'ab|c', 'a|bc');
    fx(cursorCharLeft, '|abc', null);
    fx(cursorCharRight, 'abc|', null);
    fx(cursorCharRight, 'a|\nb', 'a\n|b');
    fx(cursorCharLeft, 'a^bc|d', 'a|bcd');
    fx(cursorCharRight, 'a|bc^d', 'abc|d');
    fx(cursorCharRight, '|a|b', 'a|b|');
  });

  it('steps over grapheme clusters', () => {
    fx(cursorCharRight, '|👩‍💻x', '👩‍💻|x');
    fx(cursorCharLeft, '👩‍💻|x', '|👩‍💻x');
    fx(cursorCharRight, '|e\u0301x', 'e\u0301|x');
    fx(cursorCharLeft, 'e\u0301|x', '|e\u0301x');
    fx(cursorCharRight, '|🇫🇷!', '🇫🇷|!');
  });

  it('moves by word like VS Code', () => {
    fx(cursorWordRight, '|foo bar', 'foo| bar');
    fx(cursorWordRight, 'foo| bar', 'foo bar|');
    fx(cursorWordRight, 'foo|.bar', 'foo.|bar');
    fx(cursorWordRight, 'foo|  \nbar', 'foo  |\nbar');
    fx(cursorWordRight, 'foo  |\nbar', 'foo  \n|bar');
    fx(cursorWordLeft, 'foo bar|', 'foo |bar');
    fx(cursorWordLeft, 'foo |bar', '|foo bar');
    fx(cursorWordLeft, 'a\n|b', 'a|\nb');
    fx(cursorWordLeft, 'foo_bar|', '|foo_bar');
    fx(cursorWordLeft, 'naïve|', '|naïve');
    fx(cursorWordLeft, 'a-b|', 'a-|b');
    fx(cursorWordLeft, 'a-b|', '|a-b', { extensions: EditorState.wordChars.of('-') });
  });

  it('moves vertically keeping the goal column (tabs expanded)', () => {
    const tr = fx(cursorLineDown, 'abc|d\nx\nabcdef', 'abcd\nx|\nabcdef')!;
    expect(tr.state.selection.goalCol(0)).toBe(3);
    const r = run(cursorLineDown, tr.state);
    expect(format(r.state)).toBe('abcd\nx\nabc|def');
    fx(cursorLineUp, 'ab\n\tx|', 'ab|\n\tx');
    fx(cursorLineDown, 'abcd|e\n\tx', 'abcde\n\t|x');
    fx(cursorLineDown, 'abcd|e\n\tx', 'abcde\n\tx|', { extensions: EditorState.tabSize.of(2) });
    fx(cursorLineUp, 'a|b\ncd', '|ab\ncd');
    fx(cursorLineDown, 'ab\nc|d', 'ab\ncd|');
    fx(cursorLineUp, '|ab', null);
  });

  it('vertical motion counts wide characters as two cells', () => {
    fx(cursorLineDown, 'ab|cd\n中文字', 'abcd\n中|文字');
    fx(cursorLineDown, 'abc|d\n中文字', 'abcd\n中|文字'); // column 3 is inside 文: its start
    fx(cursorLineUp, 'abcd\n中文|字', 'abcd|\n中文字');
    fx(cursorLineDown, 'ab|\ne\u0301x', 'ab\ne\u0301x|');
  });

  it('smart home toggles between indentation and line start; end and doc edges', () => {
    fx(cursorLineStart, '  ab|c', '  |abc');
    fx(cursorLineStart, '  |abc', '|  abc');
    fx(cursorLineStart, '|  abc', '  |abc');
    fx(cursorLineStartHard, '  ab|c', '|  abc');
    fx(cursorLineEnd, 'a|bc\nd', 'abc|\nd');
    fx(cursorDocStart, 'ab\nc|d', '|ab\ncd');
    fx(cursorDocEnd, 'a|b\ncd', 'ab\ncd|');
  });

  it('jumps to the matching bracket', () => {
    fx(cursorMatchingBracket, '|(a[b]c)', '(a[b]c)|');
    fx(cursorMatchingBracket, '(a[b]c)|', '|(a[b]c)');
    fx(cursorMatchingBracket, 'a|b', null);
  });

  it('select variants extend from the anchor', () => {
    fx(selectCharRight, 'a|bc', 'a^b|c');
    fx(selectCharLeft, 'a^b|c', 'a|bc');
    fx(selectWordRight, '|foo bar', '^foo| bar');
    fx(selectWordLeft, 'foo bar|', 'foo |bar^');
    fx(selectLineDown, 'a|b\ncd', 'a^b\nc|d');
    fx(selectLineUp, 'ab\nc|d', 'a|b\nc^d');
    fx(selectLineStart, '  ab|c', '  |ab^c');
    fx(selectLineEnd, 'a|bc', 'a^bc|');
    fx(selectDocEnd, 'a|b\nc', 'a^b\nc|');
  });

  it('cursorMove takes {to, count, select}', () => {
    fx(cursorMove, '|abcdef', 'abc|def', { args: { to: 'right', count: 3 } });
    fx(cursorMove, '|abcdef', '^ab|cdef', { args: { to: 'right', count: 2, select: true } });
    fx(cursorMove, 'a\nb\n|c', '|a\nb\nc', { args: { to: 'up', count: 2 } });
    expect(cursorMove({ state: parse('|a'), dispatch: () => {} })).toBe(false);
  });

  it('acts on every cursor and merges cursors that meet', () => {
    fx(cursorLineEnd, 'a|b\nc|d', 'ab|\ncd|');
    fx(cursorDocStart, 'a|b|c', '|abc');
  });
});

describe('selection commands', () => {
  it('selectAll, selectLine, selectWord', () => {
    fx(selectAll, 'a|b\nc', '^ab\nc|');
    fx(selectLine, 'a|b\ncd', '^ab\n|cd');
    fx(selectLine, '^ab\n|cd', '^ab\ncd|');
    fx(selectLine, 'ab\nc|d', 'ab\n^cd|');
    fx(selectWord, 'foo b|ar baz', 'foo ^bar| baz');
    fx(selectWord, 'a | b', null);
  });

  it('collapses, clears secondary cursors', () => {
    fx(collapseSelection, '^ab|c', 'ab|c');
    fx(collapseSelection, 'a|bc', null);
    fx(clearSecondaryCursors, 'a‖b|c', 'a|bc');
    fx(clearSecondaryCursors, 'a|bc', null);
  });

  it('adds cursors above and below at the goal column', () => {
    fx(addCursorBelow, 'ab|c\nd\nefg', 'ab|c\nd|\nefg');
    fx(addCursorAbove, 'abc\nd|e', 'a‖bc\nd|e');
    fx(addCursorAbove, 'a|b', null);
    const t1 = run(addCursorBelow, parse('ab|c\nd\nefg')).state;
    const t2 = run(addCursorBelow, t1).state;
    expect(format(t2)).toBe('ab|c\nd|\nef|g');
    expect(t2.selection.main).toBe(2);
  });

  it('splits multi-line ranges into one range per line', () => {
    fx(splitSelectionIntoLines, 'a^bc\nde\nf|g', 'a^bc|\n^de|\n^f|g');
    fx(splitSelectionIntoLines, '^abc\n|de', '^abc|\nde');
    fx(splitSelectionIntoLines, 'a|b', null);
  });

  it('selectNextOccurrence selects the word, then adds whole-word matches, wrapping', () => {
    const s1 = run(selectNextOccurrence, parse('foo b|ar foo bar barn bar')).state;
    expect(format(s1)).toBe('foo ^bar| foo bar barn bar');
    const s2 = run(selectNextOccurrence, s1).state;
    expect(format(s2)).toBe('foo ^bar| foo ^bar| barn bar');
    const s3 = run(selectNextOccurrence, s2).state;
    expect(format(s3)).toBe('foo ^bar| foo ^bar| barn ^bar|');
    expect(run(selectNextOccurrence, s3).applied).toBe(false);
    fx(selectNextOccurrence, 'ab ^ab| ab', 'ab ^ab| ^ab|');
    fx(selectNextOccurrence, '^ba|r bar', '^ba|r ^ba|r');
  });

  it('selectAllOccurrences', () => {
    fx(selectAllOccurrences, 'x a|b y ab abc', 'x ^ab‖ y ^ab| abc');
    fx(selectAllOccurrences, '^a.|a.a.', '^a.‖^a.|^a.|');
    fx(selectAllOccurrences, ' | ', null);
  });
});

describe('typing', () => {
  it('insertText replaces every range', () => {
    fx(insertText, 'a|b^c|', 'ax|cx|', { args: { text: 'x' } });
    const tr = fx(insertText, '|', 'hi|', { args: { text: 'hi' } })!;
    expect(tr.isUserEvent('input.type')).toBe(true);
    fx(insertText, 'a|', null, { args: { text: 'x' }, extensions: EditorState.readOnly.of(true) });
  });

  it('insertNewline and insertNewlineAndIndent', () => {
    fx(insertNewline, 'a|b', 'a\n|b');
    fx(insertNewlineAndIndent, '  ab|c', '  ab\n  |c');
    fx(insertNewlineAndIndent, '  |abc', '  \n  |abc');
    fx(insertNewlineAndIndent, 'f() {|}', 'f() {\n    |\n}');
    fx(insertNewlineAndIndent, '  [|]', '  [\n      |\n  ]');
    fx(insertNewlineAndIndent, 'a^bc|d', 'a\n|d');
  });

  it('insertLineAfter and insertLineBefore keep indentation', () => {
    fx(insertLineAfter, '  a|b\nc', '  ab\n  |\nc');
    fx(insertLineBefore, 'a\n  b|c', 'a\n  |\n  bc');
    fx(insertLineAfter, 'a|\nb|', 'a\n|\nb\n|');
  });

  it('insertTab uses tabs or spaces to the next stop', () => {
    fx(insertTab, 'a|b', 'a   |b');
    fx(insertTab, 'ab|', 'ab\t|', { extensions: EditorState.indentUnit.of('\t') });
    fx(insertTab, 'abcd|', 'abcd  |', { extensions: EditorState.indentUnit.of('  ') });
    fx(indentOrInsertTab, 'a|b', 'a   |b');
    fx(indentOrInsertTab, '^ab|', '^    ab|');
    fx(indentOrInsertTab, 'a^b|', '    a^b|');
  });
});

describe('deletion', () => {
  it('deleteCharBackward/Forward, including ranges and indent stops', () => {
    fx(deleteCharBackward, 'ab|c', 'a|c');
    fx(deleteCharBackward, '|abc', null);
    fx(deleteCharBackward, 'a^bc|d', 'a|d');
    fx(deleteCharBackward, '      |x', '    |x');
    fx(deleteCharBackward, '    |x', '|x');
    fx(deleteCharBackward, '\t\t|x', '\t|x');
    fx(deleteCharBackward, 'a\n|b', 'a|b');
    fx(deleteCharBackward, '👩‍💻|', '|');
    fx(deleteCharForward, 'a|bc', 'a|c');
    fx(deleteCharForward, 'abc|', null);
    fx(deleteCharForward, '|e\u0301x', '|x');
  });

  it('merges overlapping deletions from several cursors', () => {
    fx(deleteCharBackward, 'ab|c|d', 'a|d');
    fx(deleteWordBackward, 'foo|bar|', '|');
  });

  it('deletes words and to line edges', () => {
    fx(deleteWordBackward, 'foo bar|', 'foo |');
    fx(deleteWordForward, '|foo bar', '| bar');
    fx(deleteToLineStart, 'ab\ncd|e', 'ab\n|e');
    fx(deleteToLineStart, 'ab\n|cd', 'ab|cd');
    fx(deleteToLineEnd, 'a|bc\nd', 'a|\nd');
    fx(deleteToLineEnd, 'abc|\nd', 'abc|d');
    fx(deleteToLineEnd, 'abc|', null);
  });

  it('deleteLine keeps the cursor offset on the line that moves up', () => {
    fx(deleteLine, 'ab\nc|d\nefg', 'ab\ne|fg');
    fx(deleteLine, 'ab\ncd|', 'ab|');
    fx(deleteLine, 'a|b', '|');
    fx(deleteLine, 'a|\nb|\nc', 'c|');
    fx(deleteLine, '^a\nb|\nc', 'c|');
    fx(deleteLine, '^a\n|b\nc', '|b\nc');
  });
});

describe('line commands', () => {
  it('moves lines up and down with their selections', () => {
    fx(moveLineUp, 'a\nb|c', 'b|c\na');
    fx(moveLineDown, 'a|b\nc', 'c\na|b');
    fx(moveLineUp, '|a\nb', null);
    fx(moveLineDown, 'a\n|b', null);
    fx(moveLineDown, '^a\nb|\nc\nd', 'c\n^a\nb|\nd');
    fx(moveLineDown, 'a|\nb|\nc', 'c\na|\nb|');
    fx(moveLineUp, '^a\n|b\nc', null);
    fx(moveLineDown, '^a\n|b\nc', 'b\n^a\n|c');
    fx(moveLineDown, '^\n|', '\n|');
  });

  it('copies lines down (selection to copy) and up (selection stays above)', () => {
    fx(copyLineDown, 'a|b\nc', 'ab\na|b\nc');
    fx(copyLineUp, 'a|b\nc', 'a|b\nab\nc');
    fx(copyLineDown, '^a\nb|', 'a\nb\n^a\nb|');
    fx(copyLineDown, 'a|\nb|', 'a\na|\nb\nb|');
  });

  it('indents and outdents', () => {
    fx(indentMore, 'a|b', '    a|b');
    fx(indentMore, '^a\n\nb|', '^    a\n\n    b|');
    fx(indentLess, '      a|b', '    a|b');
    fx(indentLess, '  a|b', 'a|b');
    fx(indentLess, '\ta|b', 'a|b');
    fx(indentLess, 'a|b', null);
  });

  it('toggles line comments at the common indentation', () => {
    const ext = commentTokens.of({ line: '//' });
    fx(toggleLineComment, '  a|b', '  // a|b', { extensions: ext });
    fx(toggleLineComment, '  // a|b', '  a|b', { extensions: ext });
    fx(toggleLineComment, '^  a\n\n    b|', '^  // a\n\n  //   b|', { extensions: ext });
    fx(toggleLineComment, '^//a\n// b|', '^a\nb|', { extensions: ext });
    fx(toggleLineComment, '^// a\nb|', '^// // a\n// b|', { extensions: ext });
    fx(toggleLineComment, 'a|', null);
  });

  it('joins lines', () => {
    fx(joinLines, 'a|b\n   cd', 'ab| cd');
    fx(joinLines, '^a\nb\nc|', '^a b c|');
    fx(joinLines, 'a|\n\nb', 'a|\nb');
    fx(joinLines, 'a |\nb', 'a |b');
    fx(joinLines, 'a|', null);
  });

  it('sorts lines of multi-line blocks', () => {
    fx(sortLines, '^c\nb\na|', '^a\nb\nc|');
    fx(sortLines, '^a\nb|', null);
    fx(sortLines, 'b|\na', null);
  });

  it('trims trailing whitespace', () => {
    fx(trimTrailingWhitespace, 'a  \nb\t|\nc', 'a\nb|\nc');
    fx(trimTrailingWhitespace, 'a|', null);
  });
});

describe('character commands', () => {
  it('transposes characters', () => {
    fx(transposeChars, 'ab|c', 'acb|');
    fx(transposeChars, 'abc|', 'acb|');
    fx(transposeChars, '|abc', null);
    fx(transposeChars, 'a\n|b', null);
  });

  it('changes case of ranges or the word under the cursor', () => {
    fx(upperCase, 'a^bc|d', 'a^BC|d');
    fx(upperCase, 'x fo|o y', 'x FO|O y');
    fx(lowerCase, '|ABC^', '|abc^');
    fx(upperCase, '^ß|', '^SS|');
    fx(upperCase, 'A|B', null);
  });
});

describe('command registry', () => {
  it('lists every built-in with an editor.* id, unique, with metadata', () => {
    const ids = builtinCommands.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of builtinCommands) {
      expect(c.id).toMatch(/^editor\.[a-zA-Z]+$/);
      expect(c.title.length).toBeGreaterThan(0);
    }
    expect(ids.length).toBeGreaterThanOrEqual(65);
  });

  it('runs commands by id, honours isEnabled and facet registrations', () => {
    let state = EditorState.create({ doc: 'ab', selection: { anchor: 2 }, extensions: history() });
    const dispatch = (tr: Transaction) => {
      state = tr.state;
    };
    expect(isCommandEnabled(state, 'editor.undo')).toBe(false);
    expect(runCommand({ state, dispatch }, 'editor.insertText', { text: '!' })).toBe(true);
    expect(state.sliceDoc()).toBe('ab!');
    expect(isCommandEnabled(state, 'editor.undo')).toBe(true);
    expect(runCommand({ state, dispatch }, 'editor.undo')).toBe(true);
    expect(state.sliceDoc()).toBe('ab');
    expect(runCommand({ state, dispatch }, 'editor.nope')).toBe(false);

    const custom = EditorState.create({
      extensions: commands.of([
        { id: 'my.hello', title: 'Hello', category: 'edit', run: ({ state: s, dispatch: d }) => (d(s.update({ changes: { from: 0, insert: 'hello' } })), true) },
        { id: 'editor.selectAll', title: 'Overridden', category: 'selection', run: () => false },
      ]),
    });
    expect(getCommand(custom, 'editor.selectAll')!.title).toBe('Overridden');
    expect(listCommands(custom).some((c) => c.id === 'my.hello')).toBe(true);
    let out = custom;
    expect(runCommand({ state: custom, dispatch: (tr) => (out = tr.state) }, 'my.hello')).toBe(true);
    expect(out.sliceDoc()).toBe('hello');
  });

  it('read-only disables editing commands but not motion', () => {
    const ro = EditorState.create({ doc: 'abc', extensions: EditorState.readOnly.of(true) });
    expect(isCommandEnabled(ro, 'editor.deleteLine')).toBe(false);
    expect(isCommandEnabled(ro, 'editor.cursorCharRight')).toBe(true);
    for (const c of builtinCommands.filter((info) => info.category === 'edit')) {
      expect(c.run({ state: ro, dispatch: () => {} }, { text: 'x' }), c.id).toBe(false);
    }
  });

  it('every command dispatches exactly one transaction tagged with a userEvent', () => {
    const state = parse('^  foo(bar) baz\n\tqux foo|\nend', [commentTokens.of({ line: '#' }), history()]);
    for (const c of builtinCommands) {
      let count = 0;
      let tr: Transaction | null = null;
      const ok = c.run(
        {
          state,
          dispatch: (t: Transaction) => {
            count++;
            tr = t;
          },
        },
        c.id === 'editor.cursorMove' ? { to: 'right' } : { text: 'x' },
      );
      expect(count, c.id).toBe(ok ? 1 : 0);
      if (tr) expect((tr as Transaction).annotation(Transaction.userEvent), c.id).toBeTruthy();
    }
  });
});
