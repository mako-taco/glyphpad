<!-- order: 2 -->
# Writing plugins

Everything glyphpad does beyond typing is an extension: line numbers, search, folding, bracket matching, syntax highlighting, language servers and motion blur are all written against the API in this guide, with no private hooks. So anything a built-in does, your plugin can do too.

This guide starts with the state model (extensions, facets, fields and effects), then covers each place a plugin can hook into the view, with a working example for each, and ends with performance rules.

## Extensions

An `Extension` is a value you put in a state's configuration: a facet value, a state field, a view plugin, a compartment, or an array of any of these, nested as deep as you like. Your plugin's public API is usually one function that returns an extension:

```ts
import type { Extension } from 'glyphpad';
import { highlightWhitespace } from 'glyphpad/whitespace';
import { lineNumbers } from 'glyphpad/gutter';

export function myPlugin(options: { showWhitespace?: boolean } = {}): Extension {
  return [lineNumbers(), options.showWhitespace ? highlightWhitespace() : []];
}
```

The configuration is flattened in order. Where order matters (which gutter comes first, which input hook runs first, whose decorations draw on top), earlier wins, and you can move an extension into a precedence bucket:

```ts
import { Prec, type Extension } from 'glyphpad';
declare const myKeyHandling: Extension;
declare const myFallback: Extension;

const config = [Prec.highest(myKeyHandling), Prec.lowest(myFallback)];
```

The buckets are `highest`, `high`, `default`, `low` and `lowest`.

An extension that appears more than once (the same object) is included only once, so it's safe for two plugins to both include a shared dependency such as `tooltips` or `panels`.

## Facets

A facet collects values from many extensions and combines them into one output. Built-in facets include `EditorState.tabSize`, `decorations`, `gutters`, `commands`, `inputHooks` and `syntaxTheme`. Define your own to make your plugin configurable by others:

```ts
import { EditorState, Facet } from 'glyphpad';

/** Characters that trigger completion; extensions add to the set. */
export const completionTriggers = Facet.define<string, string>({
  name: 'completionTriggers',
  combine: (values) => values.join(''),
});

const state = EditorState.create({ extensions: [completionTriggers.of('.'), completionTriggers.of(':')] });
state.facet(completionTriggers); // '.:'
```

Without `combine`, the output is the readonly array of inputs in precedence order. `compare` decides when the output counts as changed (by identity by default), and `static: true` promises the facet is only ever given plain `of` values, which lets lookups skip dependency tracking.

A facet value can be computed from the state, and is recomputed only when its dependencies change:

```ts
import { EditorState } from 'glyphpad';
import { completionTriggers } from './completion-triggers.js';

// Recomputed when the document changes ('doc'), not on selection changes.
const fromDoc = completionTriggers.compute(['doc'], (state) => (state.doc.length > 1e6 ? '' : '.'));
```

Dependencies are `'doc'`, `'selection'`, other facets and state fields. `facet.from(field, get?)` is the shorthand for a value read from one field.

## State fields

A `StateField` holds plugin state that lives in the `EditorState`, so it's undone, redone, kept per document and visible to every other extension. Its `update` is a pure function of the old value and a transaction:

```ts
import { StateField } from 'glyphpad';

/** How many edits were made since the state was created. */
export const editCount = StateField.define<number>({
  name: 'editCount',
  create: () => 0,
  update: (count, tr) => (tr.docChanged ? count + 1 : count),
});
```

Read it with `state.field(editCount)`; `state.field(editCount, false)` returns `undefined` instead of throwing when the field isn't configured. `editCount.init((state) => 42)` is an extension that includes the field with a different starting value.

A field can provide facet values derived from it with `provide`, which is how a field supplies decorations, tooltips or panels:

```ts
import { StateField, decorations, Decoration, type RangeSet } from 'glyphpad';

const highlighted = StateField.define<RangeSet>({
  create: () => Decoration.none,
  update: (set, tr) => (tr.docChanged ? set.map(tr.changes) : set),
  provide: (f) => decorations.from(f),
});
```

Return the same object from `update` when nothing changed. Consumers compare by identity, so a new object with equal contents makes them redo work.

## State effects

Effects are typed messages attached to a transaction. Use them to change a state field from outside, and as a messaging bus between plugins:

```ts
import { StateEffectType, StateField, type EditorView } from 'glyphpad';

const setMarked = StateEffectType.define<{ from: number; to: number } | null>({
  name: 'setMarked',
  // Keep the range pointing at the same text if the effect is mapped through changes (undo, redo).
  map: (v, changes) => (v ? { from: changes.mapPos(v.from, 1), to: changes.mapPos(v.to, -1) } : null),
});

const marked = StateField.define<{ from: number; to: number } | null>({
  create: () => null,
  update(value, tr) {
    if (value && tr.docChanged) value = { from: tr.changes.mapPos(value.from, 1), to: tr.changes.mapPos(value.to, -1) };
    for (const e of tr.effects) if (e.is(setMarked)) value = e.value;
    return value;
  },
});

export function mark(view: EditorView, from: number, to: number): void {
  view.dispatch({ effects: setMarked.of({ from, to }) });
}
```

`StateEffect.reconfigure` and `StateEffect.appendConfig` are built-in effects that change the configuration; `compartment.reconfigure(ext)` makes a targeted one.

## Filtering transactions

`EditorState.transactionFilter` sees every transaction (except those dispatched with `filter: false`) and can let it through, replace it, or cancel it by returning `null`. Use it for read-only regions or to keep the selection inside a range:

```ts
import { EditorState, type Transaction } from 'glyphpad';

/** The first line can't be edited. */
const lockFirstLine = EditorState.transactionFilter.of((tr: Transaction) => {
  if (!tr.docChanged) return tr;
  const end = tr.startState.doc.lineEnd(0);
  return tr.changes.touchesRange(0, end) ? null : tr;
});
```

`EditorState.transactionExtender` runs after the filters and can add effects or annotations, for example to tag every transaction that crosses a boundary.

## View plugins

A state field describes the document; a view plugin describes what's on screen. Use one when your plugin needs the view: the visible range, DOM, timers, network requests, or anything that should exist only while the editor is mounted.

```ts
import { ViewPlugin, type EditorView, type ViewUpdate } from 'glyphpad';

export const cursorPosition = ViewPlugin.define((view: EditorView) => {
  const dom = document.createElement('div');
  dom.className = 'cursor-position';
  view.dom.appendChild(dom);

  const render = (): void => {
    const head = view.state.selection.head(view.state.selection.main);
    const line = view.state.doc.lineNumberAt(head);
    dom.textContent = `Ln ${line + 1}, Col ${head - view.state.doc.lineStart(line) + 1}`;
  };
  render();

  return {
    update(u: ViewUpdate) {
      if (u.selectionSet || u.docChanged) render();
    },
    destroy() {
      dom.remove();
    },
  };
});
```

The plugin object itself is the extension. `view.plugin(cursorPosition)` returns its instance in a view, or `null`.

**Lifecycle.** The `create` function runs when the plugin enters a view's configuration, at mount or when a compartment adds it. `update` runs once per frame, with every transaction since the previous frame coalesced into one `ViewUpdate`. `destroy` runs when the plugin leaves the configuration or the view is destroyed; remove everything you added there.

**ViewUpdate** has `state`, `startState`, `transactions` (oldest first) and the flags `docChanged`, `selectionSet`, `viewportChanged`, `focusChanged`, `geometryChanged` (size, DPR or font) and `configChanged`. The same `ViewUpdate` object is reused every frame, so read what you need during the call and don't keep a reference to it or its `transactions` array.

**Dispatching inside `update`** is allowed; the transaction is applied after the frame.

**Errors** thrown by a plugin are caught and reported to the `exceptionSink` facet (default `console.error`), and the faulty plugin is disabled. The editor keeps running.

A plugin spec can also provide decorations, DOM event handlers and other extensions:

```ts
import { ViewPlugin, type RangeSet } from 'glyphpad';
declare function build(): RangeSet;

const plugin = ViewPlugin.define(
  (view) => ({ decorations: build(), update() {} }),
  {
    decorations: (p) => p.decorations,
    eventHandlers: {
      dblclick(event, view) {
        console.log('double click at', view.posAtCoords({ x: (event as MouseEvent).offsetX, y: (event as MouseEvent).offsetY }));
        return false; // true calls preventDefault and stops the core's handling
      },
    },
    provide: (p) => [],
  },
);
```

## Decorations

Decorations style ranges of the document. They're `RangeSet`s whose values are numeric style ids, stored in typed arrays so millions of ranges stay cheap.

| Kind | Made with | Draws |
|---|---|---|
| Mark | `Decoration.mark(style)` | Text color, background, bold, italic, underline, squiggle, strikethrough on a range |
| Line | `Decoration.line(style)` | A background across every line the range touches |

```ts
import { Decoration } from 'glyphpad';

const error = Decoration.mark({ underline: 'squiggle', color: '#e51400' });
const added = Decoration.line({ background: '#2ea04326' });
const todo = Decoration.mark({ color: '#ffffff', background: '#d29922', fontWeight: 'bold' });
```

Create style ids once, at module level or when the extension is created, not per update: `Decoration.mark` interns the style in a page-wide table and returns a small integer.

Build a set either from objects, in any order:

```ts
import { Decoration } from 'glyphpad';
declare const error: number, added: number;

const set = Decoration.set([
  { from: 40, to: 52, value: error },
  { from: 0, to: 0, value: added },
]);
```

or, faster and without allocating per range, with a `RangeSetBuilder` in document order:

```ts
import { RangeSetBuilder } from 'glyphpad';
declare const todo: number;
declare const matches: { from: number; to: number }[];

const b = new RangeSetBuilder();
for (const m of matches) b.add(m.from, m.to, todo); // sorted by from
const set = b.finish();
```

Provide decorations through the `decorations` facet: from a state field (`decorations.from(field)`) when they belong to the document, such as diagnostics or bookmarks, or from a view plugin's `decorations` spec when they depend on what's visible, such as search matches or highlighting. A function `(view) => RangeSet` is also accepted. Sets from higher-precedence extensions draw over lower ones; syntax highlighting is under all of them.

Map a document-tied set through edits with `set.map(tr.changes)`.

Widget, replace and block decorations (inline elements, hidden ranges, rows between lines) aren't built yet. Folding hides lines with the `hiddenLines` facet below.

### Example: highlight TODO comments in the viewport

```ts
import { Decoration, RangeSetBuilder, ViewPlugin, type EditorView, type RangeSet, type ViewUpdate } from 'glyphpad';

const todoStyle = Decoration.mark({ color: '#1f2328', background: '#f2cc60', fontWeight: 'bold' });
const TODO = /\b(TODO|FIXME|XXX)\b/g;

function build(view: EditorView): RangeSet {
  const b = new RangeSetBuilder();
  const doc = view.state.doc;
  const { from, to } = view.visibleLines;
  for (let line = from; line <= to && line < doc.lineCount; line++) {
    const start = doc.lineStart(line);
    const text = doc.sliceString(start, doc.lineEnd(line));
    for (const m of text.matchAll(TODO)) b.add(start + m.index, start + m.index + m[0].length, todoStyle);
  }
  return b.finish();
}

export const todoHighlight = ViewPlugin.define(
  (view) => {
    let set = build(view);
    return {
      get set() {
        return set;
      },
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged) set = build(u.view);
      },
    };
  },
  { decorations: (p) => p.set },
);
```

## Render layers

For shapes that aren't text styles (indent guides, rulers, the active line, diagnostic underlines, bracket boxes), draw rectangles with a render layer. Layers are batched into the core's rectangle pass, so they cost no extra draw calls, and they're rebuilt without relaying out text when only the selection or scroll position changes.

```ts
import { parseColor, renderLayer, type EditorView, type LayerSink } from 'glyphpad';

/** A vertical ruler at column 80. */
export function ruler(column = 80, color = '#8080804d') {
  const rgba = parseColor(color);
  return renderLayer.of({
    under: true,
    build(view: EditorView, sink: LayerSink, firstLine: number, lastLine: number) {
      for (let line = firstLine; line <= lastLine; line++) sink.box(line, column, 0, 0, 1, Math.round(view.lineHeight * view.metrics.dpr), rgba);
    },
  });
}
```

`build` runs for the visible lines whenever the view rebuilds its rectangles: scrolling, edits, selection changes, or when you call `view.requestLayers()` because your own data changed. The sink takes colors packed as `0xRRGGBBAA` (use `parseColor` once, outside `build`) and offers:

| Method | Draws |
|---|---|
| `cells(line, c0, c1, color, h?)` | Cells `[c0, c1)` of a line by column; with `h`, a strip of that height at the bottom (an underline) |
| `range(from, to, color)` | Over document offsets `[from, to)` within one line |
| `box(line, col, x, y, w, h, color)` | A `w`×`h` device-pixel box offset from the top-left corner of a cell, for guides and marks |
| `rect(x, y, w, h, color)` | A rectangle in device pixels |

`under: true` draws below the text; otherwise the layer draws over it.

## Gutters

A gutter is a column of text left of the content, drawn by the GPU like the text itself. `lineText` writes a line's marker as code points into a scratch array and returns how many it wrote:

```ts
import { StateEffectType, StateField, gutter, type Extension } from 'glyphpad';

const toggleBreakpoint = StateEffectType.define<number>({ name: 'toggleBreakpoint' });

/** Line-start offsets that have a breakpoint, kept on their lines through edits. */
const breakpointField = StateField.define<ReadonlySet<number>>({
  create: () => new Set(),
  update(set, tr) {
    if (tr.docChanged && set.size > 0) {
      const doc = tr.state.doc;
      const next = new Set<number>();
      for (const pos of set) next.add(doc.lineStart(doc.lineNumberAt(tr.changes.mapPos(pos))));
      set = next;
    }
    for (const e of tr.effects) {
      if (!e.is(toggleBreakpoint)) continue;
      const next = new Set(set);
      if (!next.delete(e.value)) next.add(e.value);
      set = next;
    }
    return set;
  },
});

export function breakpoints(): Extension {
  return [
    breakpointField,
    gutter({
      id: 'breakpoints',
      width: 1, // cells
      color: '#e51400',
      lineText(view, line, out) {
        if (!view.state.field(breakpointField).has(view.state.doc.lineStart(line))) return 0;
        out[0] = 0x25cf; // ●
        return 1;
      },
      changed: (state, prev) => state.field(breakpointField) !== prev.field(breakpointField),
      pointerdown(view, line) {
        view.dispatch({ effects: toggleBreakpoint.of(view.state.doc.lineStart(line)) });
        return true; // don't select the line
      },
    }),
  ];
}
```

| Option | Meaning |
|---|---|
| `id` | Unique name |
| `width` | Cells, or `(view) => number`, re-read when the configuration or line count changes |
| `lineText(view, line, out)` | Writes code points into `out`, returns the count |
| `align` | `'left'` or `'right'` (line numbers are right-aligned) |
| `color` | CSS hex text color; default the theme's `gutter` |
| `lineDependent` | The text depends on the line number, so it changes when lines are inserted above. Default true; set false for markers |
| `changed(state, prev)` | Return true when your data changed, so visible gutter rows are redrawn |
| `pointerdown(view, line, event)` | A click in the gutter; return true to stop the core's line selection |

Gutters stack left to right in precedence order.

## Hiding lines

The `hiddenLines` facet takes flat lists of inclusive line ranges, `[from0, to0, from1, to1, …]`, that the view skips. `glyphpad/fold` is built on it; use it for your own collapsing, such as hiding unchanged regions in a diff.

```ts
import { hiddenLines } from 'glyphpad';

const hideLicenseHeader = hiddenLines.of([0, 19]);
```

## Tooltips

`glyphpad/tooltip` positions DOM elements at document positions, follows scrolling, clamps them to the editor and hides them when their anchor scrolls away.

For hover information, give `hoverTooltip` a function from a position to a tooltip (or a promise of one):

```ts
import { hoverTooltip, tooltipBox } from 'glyphpad/tooltip';

export const charCode = hoverTooltip((view, pos) => {
  const code = view.state.doc.charCodeAt(pos);
  if (Number.isNaN(code)) return null;
  return { pos, create: () => ({ dom: tooltipBox(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`) }) };
}, { delay: 300 });
```

For tooltips driven by state, such as autocomplete, provide `showTooltip` values from a field (`null` shows nothing) and include `tooltips` once:

```ts
import { StateField } from 'glyphpad';
import { showTooltip, tooltipBox, tooltips, type Tooltip } from 'glyphpad/tooltip';

const cursorTooltip = StateField.define<Tooltip | null>({
  create: () => null,
  update(tip, tr) {
    if (!tr.selectionSet) return tip;
    const head = tr.state.selection.head(tr.state.selection.main);
    return { pos: head, above: true, create: () => ({ dom: tooltipBox(`offset ${head}`) }) };
  },
  provide: (f) => [showTooltip.from(f), tooltips],
});
```

A tooltip's `create` returns `{ dom, mount?, update?, destroy? }`. A tooltip object that stays the same between states keeps its DOM.

## Panels

`glyphpad/panel` docks DOM above or below the editor, taking height from the canvas. The search bar is a panel.

```ts
import { StateEffectType, StateField, type ViewUpdate } from 'glyphpad';
import { panels, showPanel, type PanelConstructor } from 'glyphpad/panel';

export const toggleStatus = StateEffectType.define<boolean>();

const statusBar: PanelConstructor = (view) => {
  const dom = document.createElement('div');
  dom.style.cssText = 'padding:2px 8px;background:var(--gp-gutter);color:var(--gp-background)';
  const render = () => (dom.textContent = `${view.state.doc.lineCount} lines, ${view.state.selection.count} cursor(s)`);
  render();
  return { dom, update: (u: ViewUpdate) => void ((u.docChanged || u.selectionSet) && render()) };
};

export const statusPanel = StateField.define<boolean>({
  create: () => true,
  update: (on, tr) => tr.effects.reduce((v, e) => (e.is(toggleStatus) ? e.value : v), on),
  provide: (f) => [showPanel.from(f, (on) => (on ? statusBar : null)), panels],
});
```

Panels bind no keys. If yours has inputs, publish a context key while it's focused so a binding layer can scope bindings to it, the way the search panel publishes `searchInputFocus`.

## Commands

Register named commands with the `commands` facet. They show up in `view.commands.list()` (for palettes and shortcut editors), run through `view.exec(id, args)`, and can be bound by any binding layer.

```ts
import { commands, type CommandTarget } from 'glyphpad';

function insertDate({ state, dispatch }: CommandTarget): boolean {
  if (state.readOnly) return false;
  const text = new Date().toISOString().slice(0, 10);
  const sel = state.selection;
  const changes = [];
  for (let i = 0; i < sel.count; i++) changes.push({ from: sel.from(i), to: sel.to(i), insert: text });
  dispatch(state.update({ changes, userEvent: 'input' }));
  return true;
}

export const dateCommands = commands.of([
  {
    id: 'myPlugin.insertDate',
    title: 'Insert Date',
    category: 'edit',
    run: insertDate,
    isEnabled: (state) => !state.readOnly,
  },
]);
```

A command takes `{ state, dispatch }` and optional `args`, and returns whether it applied. Return `false` when it doesn't apply, so a binding layer can try the next binding for the same key. Commands that need the view receive it too: inside `run`, the target is the `EditorView` when run through `view.exec`.

Prefix ids with your plugin's name. A higher-precedence registration of an id replaces a lower one, which is how you override a built-in command.

## Context keys

Add context keys so key bindings and UI can depend on your plugin's state:

```ts
import { contextKey } from 'glyphpad';
import { editCount } from './edit-count.js';

const keys = contextKey.of({
  name: 'myPlugin.dirty',
  type: 'boolean',
  description: 'The document has edits',
  compute: (view) => view.state.field(editCount) > 0,
});
```

A binding can then say `when: 'editorTextFocus && myPlugin.dirty'`. Values are recomputed lazily, only when someone reads or subscribes.

## Input

The core owns a hidden textarea and turns the browser's input into transactions. Plugins can step in at several points.

**`inputHooks`** see raw keyboard, `beforeinput`, composition and focus events before the core does. This is the layer binding libraries build on.

```ts
import { inputHooks, MOD_CTRL, MOD_META } from 'glyphpad';

const saveShortcut = inputHooks.of({
  keydown(event, view, info) {
    if (event.key !== 's' || (info.mods & (MOD_CTRL | MOD_META)) === 0) return false;
    console.log('save', view.state.doc.length);
    return true; // handled: preventDefault, and the core does nothing
  },
});
```

`info` is a reused struct with the precomputed `keystroke`, `code` and `key` ids, modifier bits (`MOD_CTRL`, `MOD_SHIFT`, `MOD_ALT`, `MOD_META`), `repeat` and `composing`. Key hooks are skipped while an IME composition is active, unless the hook sets `duringComposition: true`. `beforeinput(event, intent, view)` intercepts native editing intents such as `insertText` and `deleteContentBackward`; `composition(info, view)` observes IME composition; `focus` and `blur` see focus changes.

**`inputHandler`** intercepts typed text at the main selection, after the input layer has worked out what was typed. Auto-closing brackets is built on it:

```ts
import { inputHandler } from 'glyphpad';

/** Typing "->" inserts an arrow. */
const arrows = inputHandler.of((view, from, to, text) => {
  if (text !== '>' || view.state.sliceDoc(from - 1, from) !== '-') return false;
  view.dispatch({ changes: { from: from - 1, to, insert: '→' }, selection: { anchor: from }, userEvent: 'input.type' });
  return true;
});
```

**`inputIntents`** maps the browser's editing intents to commands: `insertLineBreak` to `editor.insertNewline`, `deleteWordBackward` to `editor.deleteWordBackward`, `historyUndo` to `editor.undo`, and so on. Remap one, or disable it with `null`:

```ts
import { inputIntents } from 'glyphpad';

const indentOnEnter = inputIntents.of({ insertLineBreak: 'editor.insertNewlineAndIndent', historyUndo: null });
```

**Mouse.** View plugins get DOM events through `eventHandlers` (above). `mouseSelectionStyle` replaces the primary-button drag selection, for example for a vim visual-block mode. `@glyphpad/lsp`'s Cmd+click is built from a view plugin's `pointerdown` and `pointermove` handlers.

## Syntax highlighting

To add a language glyphpad doesn't have an adapter for, write a token source. It's called for the window around the viewport and writes tokens in document order:

```ts
import { type EditorState } from 'glyphpad';
import { scope, tokenSource, type TokenSink } from 'glyphpad/highlight';

const NUMBER = scope('number');
const COMMENT = scope('comment');

/** Highlights numbers, and lines starting with '#' as comments. */
export const simpleHighlight = tokenSource((state: EditorState, from: number, to: number, sink: TokenSink) => {
  const doc = state.doc;
  for (let line = doc.lineNumberAt(from); line < doc.lineCount; line++) {
    const start = doc.lineStart(line);
    if (start >= to) break;
    const text = doc.sliceString(start, doc.lineEnd(line));
    if (text.startsWith('#')) {
      sink.add(start, start + text.length, COMMENT);
      continue;
    }
    for (const m of text.matchAll(/\d+(\.\d+)?/g)) sink.add(start + m.index, start + m.index + m[0].length, NUMBER);
  }
});
```

Scope ids come from `scope(name)` once, outside the callback. The active syntax theme styles them. For tokenizers that keep their own incremental state, implement the `Highlighter` interface (`update(state, changes)`, `tokens(from, to)`, `dispose()`) and pass a factory to `highlighter(create)`.

## GPU render passes

Plugins can add their own WebGL2 shaders as render passes or post-processing over the editor's output. See [GPU render passes](gpu-passes.md).

## Performance rules

glyphpad keeps typing and scrolling free of garbage-collection pauses by not allocating in per-frame code. Built-in plugins are held to this by lint rules; your plugins don't have to be, but these habits keep them fast:

- **Do work in proportion to what's visible.** Use `view.visibleLines` in view plugins and the `firstLine`/`lastLine` arguments in render layers. Don't scan the whole document on every update.
- **Check the update flags.** Rebuild only when `docChanged`, `viewportChanged` or your own effect says something relevant changed.
- **Create once, reuse.** Intern style ids, scope ids and packed colors when the extension is created. Reuse scratch arrays across calls.
- **Don't hold borrowed data.** `ViewUpdate`, `KeyInfo`, `CompositionInfo`, the gutter's `out` array and the `LayerSink` are reused by the core; read them during the call only. Development builds check this and throw a `StaleBorrowError` when they catch a borrowed array used after its call.
- **Return the same value when nothing changed** from state field updates and facet computations, so dependents can skip work.
- **Debounce network work.** Language servers, linters and spell checkers should run on a timer or idle callback, not on every keystroke.

The `glyphpad/stats` overlay shows per-frame timings and allocation counters while you develop.

## Read next

- [Language servers](language-servers.md): a complete, real plugin built on this API.
- [Key bindings](keybindings.md): bind your commands to keys.
- The [demo's plugin showcase](https://github.com/mako-taco/glyphpad/blob/main/apps/demo/src/showcase.ts) and the built-ins in [`packages/core/src`](https://github.com/mako-taco/glyphpad/tree/main/packages/core/src) are working examples of every extension point.
