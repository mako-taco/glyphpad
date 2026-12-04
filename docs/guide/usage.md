<!-- order: 1 -->
# Usage

This guide covers putting an editor on a page and driving it from your code: documents, transactions, configuration, themes, syntax highlighting and commands. To add behavior of your own, read [Writing plugins](plugins.md) next.

## A first editor

```ts
import { EditorState, EditorView } from 'glyphpad';
import { basicSetup } from 'glyphpad/basic-setup';

const view = new EditorView({
  parent: document.getElementById('editor')!,
  state: EditorState.create({
    doc: 'console.log("hello, world");\n',
    extensions: [basicSetup],
  }),
});
```

The view fills its `parent`, so give the parent a size with CSS (`height: 400px`, or a flex child). It follows the parent's size with a `ResizeObserver` and the device pixel ratio as it changes.

`basicSetup` adds line numbers, undo history, the active-line highlight, bracket matching and auto-close, occurrence highlighting, indent guides, whitespace in selections, search and replace, folding with its gutter, screen-reader announcements and the Canvas2D fallback renderer. `minimalSetup` in the same module is line numbers, history and search.

The core binds no keys. Typing, Enter, Backspace, Delete, arrow keys and undo work through the browser's own editing intents, which keeps a bare editor usable and accessible. For everything else (Cmd+D, Alt+Up, Cmd+F, Cmd+/ and so on) add a binding layer; [Key bindings](keybindings.md) shows how, including a complete VS Code keymap in the demo app.

## Fonts

glyphpad lays text out on a grid of identical cells, so it needs a monospace font. Load the font before you create the view; the view measures it once.

```ts
import { EditorView } from 'glyphpad';

await document.fonts.load('14px "JetBrains Mono"');

const view = new EditorView({
  parent: document.getElementById('editor')!,
  doc: 'let x = 1;',
  font: { family: '"JetBrains Mono", ui-monospace, monospace', size: 14, lineHeight: 1.4 },
});
```

The default family is JetBrains Mono, then Fira Code, Menlo, Consolas and DejaVu Sans Mono. A view uses up to four faces of one family: regular, bold, italic and bold italic. Load all four if syntax themes use bold or italic, otherwise the browser synthesizes them. Wide characters (CJK, most emoji) take two cells; combining marks join their base character; control characters show a placeholder.

`view.setFontSize(size)` changes the size at run time, and `wheel: { zoom: true }` lets Ctrl+wheel (pinch on a trackpad) zoom.

## View options

`new EditorView(config)` takes:

| Option | Default | Meaning |
|---|---|---|
| `parent` | none | Element the editor is appended to |
| `state` | empty | The initial `EditorState` |
| `doc`, `extensions` | | Shorthand for `state: EditorState.create({ doc, extensions })` |
| `font` | JetBrains Mono stack, 14 px, 1.4 | `{ family, size, lineHeight }`; `lineHeight` is a multiple of the size |
| `theme` | `lightTheme` | Editor colors (see [Themes](#themes)) |
| `renderer` | `'auto'` | `'webgl2'`, `'canvas2d'`, or `'auto'` to use WebGL2 and fall back to Canvas2D when WebGL2 is missing or its context keeps getting lost (needs `canvas2d()` from `glyphpad/canvas2d`, which `basicSetup` includes) |
| `wheel` | | `{ smooth, zoom }` |
| `mouse` | | `{ multiCursorModifier: 'alt' \| 'mod', dragAndDrop }` |
| `scrollbars` | | `{ size, minThumb }` in CSS px |
| `caretBlink` | 530 | Blink interval in ms; 0 for a steady caret (also the default under `prefers-reduced-motion`) |
| `overscan` | 4 | Rows laid out beyond the visible ones |
| `ariaLabel` | | Accessible name of the editor's text input |
| `statsOverlay` | false | Frame timing overlay (needs `statsOverlay()` from `glyphpad/stats` in the state) |
| `gpu` | private device | A shared render device for pages with many editors (see [Many editors on one page](#many-editors-on-one-page)) |

Call `view.destroy()` when you remove the editor. It destroys plugins, releases GPU resources and removes every listener and element the editor or its plugins added.

## State and documents

An `EditorState` is an immutable value: the document, the selection and the configured extensions. You never change a state; you make a transaction that produces a new one.

```ts
import { EditorState } from 'glyphpad';

const state = EditorState.create({ doc: 'one\ntwo\nthree', selection: { anchor: 4 } });

state.doc.length;            // 13
state.doc.lineCount;         // 3
state.doc.line(1).text;      // 'two'      (lines count from 0)
state.doc.lineNumberAt(5);   // 1
state.doc.lineStart(2);      // 8
state.doc.sliceString(0, 3); // 'one'
state.sliceDoc(4, 7);        // 'two'
state.selection.main;        // index of the main range
state.selection.head(state.selection.main); // 4
```

`state.doc` is a `TextBuffer`, a piece tree that keeps edits cheap at any size: inserting a character into a 100 MB file costs the same as into a small one. Line breaks are normalized to `\n` inside the buffer; `doc.eol` remembers the original style and `doc.serialize()` writes it back.

Positions are UTF-16 offsets, the same units as JavaScript string indices.

### Transactions

```ts
import { EditorView } from 'glyphpad';
declare const view: EditorView;

// Insert at the start, and put the cursor after it.
view.dispatch({
  changes: { from: 0, insert: '// header\n' },
  selection: { anchor: 10 },
  scrollIntoView: true,
});

// Several changes at once. Offsets refer to the document before the transaction.
view.dispatch({
  changes: [
    { from: 0, to: 2, insert: 'let' },
    { from: 10, to: 12 },
  ],
  userEvent: 'input.format',
});
```

A `TransactionSpec` can hold `changes`, `selection`, `effects` (typed messages for extensions, see [Writing plugins](plugins.md#state-effects)), `annotations`, `scrollIntoView` and a `userEvent` string such as `input.type`, `delete.backward` or `select.pointer`. Extensions use the user event to decide, for example, whether consecutive edits join one undo step.

Without a view, apply transactions to a state directly; this is how tests and servers use the editor headlessly:

```ts
import { EditorState } from 'glyphpad';

let state = EditorState.create({ doc: 'abc' });
const tr = state.update({ changes: { from: 3, insert: 'def' } });
state = tr.state;
state.doc.toString(); // 'abcdef'
```

To replace the whole document, give one change over all of it: `{ from: 0, to: state.doc.length, insert: text }`. To swap in a different document with its own history and configuration, create a new state and call `view.setState(newState)`.

### Selections and multiple cursors

`state.selection` is a `SelectionSet`: one or more ranges, each with an `anchor` and a `head`, kept sorted and merged. It stores ranges in typed arrays, so ten thousand cursors cost little.

```ts
import { EditorView, SelectionSet } from 'glyphpad';
declare const view: EditorView;

// Three cursors; the second one is the main cursor.
view.dispatch({
  selection: SelectionSet.fromRanges([{ anchor: 0, head: 0 }, { anchor: 10, head: 15 }, { anchor: 20, head: 20 }], 1),
});

const sel = view.state.selection;
for (let i = 0; i < sel.count; i++) console.log(sel.from(i), sel.to(i), sel.isEmpty(i));
```

## Configuration

### Built-in options

These options are facets (see [Writing plugins](plugins.md#facets)); add them as extensions:

```ts
import { EditorState, commentTokens } from 'glyphpad';

const state = EditorState.create({
  doc: '',
  extensions: [
    EditorState.tabSize.of(2),          // tab stops; default 4
    EditorState.indentUnit.of('  '),    // what indentMore inserts; default four spaces
    EditorState.readOnly.of(true),      // blocks user edits; transactions you dispatch still apply
    EditorState.wordChars.of('-'),      // extra characters that count as part of a word
    commentTokens.of({ line: '#' }),    // for toggleLineComment; languages set this for you
  ],
});
```

### Changing configuration at run time

Wrap any part of the configuration in a `Compartment` to replace it later. This is how you switch languages, themes, read-only mode or optional features without recreating the editor or losing undo history.

```ts
import { Compartment, EditorState, EditorView } from 'glyphpad';
import { basicSetup } from 'glyphpad/basic-setup';

const readOnly = new Compartment();

const view = new EditorView({
  parent: document.body,
  state: EditorState.create({ doc: 'text', extensions: [basicSetup, readOnly.of(EditorState.readOnly.of(false))] }),
});

function setReadOnly(on: boolean): void {
  view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(on)) });
}
```

`StateEffect.reconfigure.of(ext)` replaces the whole configuration (keeping compartment contents) and `StateEffect.appendConfig.of(ext)` adds to it.

## Themes

Editor colors (background, text, selection, caret, gutter, scrollbars) are a `Theme` object passed to the view:

```ts
import { EditorView, darkTheme } from 'glyphpad';
declare const view: EditorView;

view.setTheme(darkTheme);
view.setTheme({ ...darkTheme, background: '#101418', caret: '#ffcc00' });
```

Colors are CSS hex strings (`#rgb`, `#rrggbb` or `#rrggbbaa`). `lightTheme` is the default.

Syntax colors are a separate extension, so they can live in the state and switch with a compartment. `glyphpad/themes/dark` and `glyphpad/themes/light` export a matching pair:

```ts
import { EditorState, EditorView } from 'glyphpad';
import { theme, dark } from 'glyphpad/themes/dark';

const view = new EditorView({
  parent: document.body,
  theme,
  state: EditorState.create({ doc: '', extensions: [dark] }),
});
```

DOM parts of the editor (tooltips, panels, the search bar) read the CSS variables `--gp-background`, `--gp-foreground`, `--gp-selection` and `--gp-gutter`, which follow the view's theme. Style your own panels with them.

## Syntax highlighting

Highlighting is pluggable. Two adapters ship with glyphpad, and you can write your own (see [Writing plugins](plugins.md#syntax-highlighting)).

### Lezer grammars

`glyphpad/lang-lezer` runs any [Lezer](https://lezer.codemirror.net/) parser, such as `@lezer/javascript`, `@lezer/python` or `@lezer/rust`. Besides colors, a Lezer language gives you tree-based bracket matching, indentation, folding and the `editor.expandSelection` / `editor.shrinkSelection` commands.

```ts
import { EditorState } from 'glyphpad';
import { basicSetup } from 'glyphpad/basic-setup';
import { lezer } from 'glyphpad/lang-lezer';
import { light } from 'glyphpad/themes/light';
import { parser } from '@lezer/javascript';

const typescript = lezer({ parser: parser.configure({ dialect: 'ts' }), name: 'typescript', lineComment: '//' });

const state = EditorState.create({ doc: 'const x: number = 1;', extensions: [basicSetup, typescript, light] });
```

Parsing is incremental and runs on the idle clock: the visible part is parsed first, the rest in small slices between frames, and parsing ahead pauses while you type. For multi-megabyte files you can move parsing into a Web Worker so the main thread only receives tokens:

```ts
import { lezer } from 'glyphpad/lang-lezer';
import { parser } from '@lezer/javascript';

const javascript = lezer({
  parser,
  name: 'javascript',
  lineComment: '//',
  worker: () => new Worker(new URL('./javascript.worker.js', import.meta.url), { type: 'module' }),
});
```

```ts
// javascript.worker.ts
import { parser } from '@lezer/javascript';
import { serveLezer } from 'glyphpad/lang-lezer-worker';

serveLezer(parser);
```

`syntaxTree(state)`, `syntaxNodeAt(state, pos)` and `ensureSyntaxTree(state, upto, timeout)` give plugins the tree. In worker mode the main-thread tree is parsed only when something asks for it.

### TextMate grammars

`glyphpad/lang-textmate` runs VS Code's TextMate grammars with `vscode-textmate` and the Oniguruma regex engine in a Web Worker. Use it for languages that have a TextMate grammar but no Lezer parser.

```ts
import { textmate } from 'glyphpad/lang-textmate';

const python = textmate({
  scopeName: 'source.python',
  grammar: () => fetch('/grammars/python.json').then((r) => r.json() as Promise<object>),
  workerUrl: '/textmate.worker.js',
  wasmUrl: '/onig.wasm',
});
```

Copy `glyphpad/lang-textmate.worker.js` and `glyphpad/onig.wasm` (both exported by the package) to where your page can load them, and point `workerUrl` and `wasmUrl` there. Grammars that include other grammars take them in `grammars: { [scopeName]: grammar }`.

### Syntax themes

A syntax theme maps scope names to styles:

```ts
import { syntaxTheme } from 'glyphpad/highlight';

const myColors = syntaxTheme.of({
  comment: { color: '#6a737d', fontStyle: 'italic' },
  keyword: { color: '#d73a49' },
  'keyword.operator': { color: '#24292e' },
  string: { color: '#032f62' },
  invalid: { color: '#cb2431', underline: 'squiggle' },
});
```

A token's scope resolves to the longest dotted prefix the theme has, so `keyword.control.js` falls back to `keyword.control`, then `keyword`. Both adapters produce the same scope names (Lezer tags are mapped to TextMate-style scopes), so one theme serves both. Styles can set `color`, `background`, `fontWeight: 'bold'`, `fontStyle: 'italic'`, `underline: 'solid' | 'squiggle'` and `strikethrough`. Several themes merge, with higher precedence winning per scope.

## Commands

Every action the editor can perform is a named command: cursor motion, selection, editing, clipboard, scrolling, folding, search. Run one by id:

```ts
import { EditorView } from 'glyphpad';
declare const view: EditorView;

view.exec('editor.selectNextOccurrence');
view.exec('editor.insertText', { text: '→' });
view.exec('editor.scrollToLine', { line: 1200, align: 'center' });
view.exec('editor.toggleLineComment');
view.exec('search.openPanel');
```

`exec` returns `false` when the command doesn't apply (nothing to undo, a read-only editor, an unknown id), which lets a binding layer fall through to its next candidate.

`view.commands` lists them, for a command palette or a shortcut editor:

```ts
import { EditorView } from 'glyphpad';
declare const view: EditorView;

for (const cmd of view.commands.list()) {
  console.log(cmd.id, cmd.title, cmd.category, view.commands.isEnabled(cmd.id));
}
const off = view.commands.onChange(() => console.log('a plugin added or removed commands'));
```

The built-in catalog has about 120 commands. The main groups:

| Group | Examples |
|---|---|
| Cursor and selection | `editor.cursorWordLeft`, `editor.selectLineEnd`, `editor.cursorPageDown`, `editor.cursorMatchingBracket`, `editor.selectAll`, `editor.expandSelection` |
| Multiple cursors | `editor.addCursorBelow`, `editor.selectNextOccurrence`, `editor.selectAllOccurrences`, `editor.splitSelectionIntoLines`, `editor.addCursorsToLineEnds`, `editor.boxSelectDown`, `editor.undoSelection` |
| Editing | `editor.insertNewlineAndIndent`, `editor.indentMore`, `editor.deleteWordBackward`, `editor.moveLineUp`, `editor.copyLineDown`, `editor.duplicateLine`, `editor.joinLines`, `editor.sortLines`, `editor.toggleLineComment`, `editor.upperCase` |
| History | `editor.undo`, `editor.redo` |
| Clipboard | `editor.copy`, `editor.cut`, `editor.paste`, `editor.copyLine`, `editor.cutLine` |
| View | `editor.scrollLineDown`, `editor.scrollToLine`, `editor.revealCursor`, `editor.zoomIn`, `editor.toggleTabFocusMode`, `editor.cancel` |
| Search (`glyphpad/search`) | `search.openPanel`, `search.findNext`, `search.selectMatches`, `search.replaceAll`, `search.toggleRegexp` |
| Folding (`glyphpad/fold`) | `fold.toggle`, `fold.foldAll`, `fold.unfoldAll`, `fold.foldLevel2` |
| Language server (`@glyphpad/lsp`) | `lsp.goToDefinition` |

Commands that work on state alone are also exported as functions, for use without a view:

```ts
import { EditorState, moveLineDown, type Transaction } from 'glyphpad';

let state = EditorState.create({ doc: 'a\nb\nc', selection: { anchor: 0 } });
moveLineDown({ state, dispatch: (tr: Transaction) => (state = tr.state) });
state.doc.toString(); // 'b\na\nc'
```

## Context keys

`view.context` holds named values describing the editor's situation, for when-clauses in key bindings and for enabling UI: `editorFocus`, `editorTextFocus`, `readOnly`, `composing`, `hasSelection`, `hasMultipleSelections`, `cursorCount`, `languageId`, `canUndo`, `canRedo`, `tabFocusMode`, `isMac`, `isWindows`, `isLinux`, plus keys from extensions such as `searchPanelOpen` and `searchInputFocus`.

```ts
import { EditorView } from 'glyphpad';
declare const view: EditorView;
declare const undoButton: HTMLButtonElement;

view.context.get('canUndo'); // true or false
const off = view.context.subscribe('canUndo', (_name, value) => (undoButton.disabled = !value));
for (const key of view.context.list()) console.log(key.name, key.type, key.description);
```

Values are recomputed only when someone reads or subscribes to them.

## Listening to changes

To save, sync or react to edits, add an `updateListener`. It runs after every transaction, before the next frame:

```ts
import { EditorState, updateListener } from 'glyphpad';

const autosave = updateListener.of((u) => {
  if (u.docChanged) localStorage.setItem('draft', u.state.doc.toString());
});

const state = EditorState.create({ doc: localStorage.getItem('draft') ?? '', extensions: [autosave] });
```

`u.transactions` holds the transactions, oldest first, and `u.startState` / `u.state` the states before and after.

For anything that touches the screen, use a view plugin instead: it runs once per frame with everything that changed since the last one (see [Writing plugins](plugins.md#view-plugins)).

View events cover things that aren't transactions:

```ts
import { EditorView } from 'glyphpad';
declare const view: EditorView;

const off = view.on('scroll', (v) => console.log(v.scrollTop, v.visibleLines.from, v.visibleLines.to));
view.on('contextmenu', (v, info) => console.log('menu at', info.pos, info.x, info.y, info.inSelection));
view.on('contextlost', () => console.warn('WebGL context lost; the editor redraws when it is restored'));
```

The events are `scroll`, `theme`, `contextmenu`, `contextlost`, `contextrestored`, `budgetexceeded`, `passerror` and `renderpassunsupported`. Each `on` returns a function that removes the listener.

## Geometry and scrolling

```ts
import { EditorView } from 'glyphpad';
declare const view: EditorView;

view.scrollIntoView(5000, { y: 'center' });
view.scrollTo({ top: 0 });
view.posAtCoords({ x: 120, y: 48 });     // document offset under a point, in px relative to view.dom
view.coordsAtPos(5000);                   // { left, top, bottom } relative to view.dom
view.visibleLines;                        // { from, to }, lines on screen
view.lineHeight;                          // CSS px
view.focus();
```

## Search, folding and the other built-ins

Each built-in is its own subpath export, so you only ship what you use, and each is written against the public plugin API. All of them are configurable:

| Module | Extension | Options |
|---|---|---|
| `glyphpad/gutter` | `lineNumbers()` | `color`, `minDigits` |
| `glyphpad/active-line` | `highlightActiveLine()` | `color`, `withSelection` |
| `glyphpad/brackets` | `bracketMatching()`, `closeBrackets()` | `brackets`, `color`, `unmatchedColor`, `maxScan`; `brackets`, `before` |
| `glyphpad/occurrences` | `highlightOccurrences()` | `color`, `wordAtCursor`, `maxLength`, `maxLineScan` |
| `glyphpad/indent-guides` | `indentGuides()` | `color`, `maxBlankRun` |
| `glyphpad/whitespace` | `highlightWhitespace()` | `mode: 'all' \| 'trailing' \| 'selection'`, `color` |
| `glyphpad/search` | `search()` | `matchColor`, `currentColor` |
| `glyphpad/fold` | `folding()`, `foldGutter()` | `placeholderColor`; `color` |
| `glyphpad/tooltip` | `hoverTooltip(source)` | `delay` |
| `glyphpad/stats` | `statsOverlay()` | |
| `glyphpad/announce` | `announcements` | |
| `glyphpad/canvas2d` | `canvas2d()` | |

Build your own set instead of `basicSetup` when you want different options:

```ts
import { EditorState, history } from 'glyphpad';
import { lineNumbers } from 'glyphpad/gutter';
import { highlightWhitespace } from 'glyphpad/whitespace';
import { search } from 'glyphpad/search';
import { folding, foldGutter } from 'glyphpad/fold';

const state = EditorState.create({
  doc: '',
  extensions: [
    lineNumbers({ minDigits: 4 }),
    history(),
    highlightWhitespace({ mode: 'all' }),
    search({ matchColor: '#ffd33d66' }),
    folding(),
    foldGutter(),
  ],
});
```

The search panel binds no keys either. It publishes `searchPanelOpen` and `searchInputFocus` so your keymap can bind Enter, Shift+Enter, Escape and the option toggles while it's focused. Folding is by indentation; a language or plugin can supply its own fold ranges through the `foldService` facet.

## Large documents

glyphpad is built to stay responsive on files of hundreds of megabytes and millions of lines:

- Only visible rows are laid out and drawn, and a keystroke re-lays out only the rows it touched.
- Very long lines (megabytes on one line) are indexed in chunks, so moving through them doesn't rescan the line.
- Highlighting covers the visible window plus a margin, and Lezer parsing can run in a worker.
- Per-frame work doesn't allocate, so there are no garbage-collection pauses while typing or scrolling.

Load large text with `EditorState.create({ doc: text })` as usual.

## Many editors on one page

Each view gets its own WebGL2 context by default. Browsers cap the number of live contexts (around 16), so pages with many editors, such as a notebook or a diff list, should share one device:

```ts
import { EditorView } from 'glyphpad';
import { createDevice } from 'glyphpad/canvas2d';

const device = createDevice({ shared: true });
const editors = [...document.querySelectorAll<HTMLElement>('.cell')].map(
  (parent) => new EditorView({ parent, doc: parent.dataset.source ?? '', gpu: device }),
);
```

`createDevice` uses WebGL2 and falls back to Canvas2D when it isn't available. Views on a shared device also share glyph atlases, so each font size is rasterized once per page.

## Read next

- [Writing plugins](plugins.md) to add decorations, gutters, commands, tooltips and panels.
- [Language servers](language-servers.md) for diagnostics, hover and go to definition.
- [Key bindings](keybindings.md) to give the editor a keymap.
