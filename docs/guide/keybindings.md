<!-- order: 4 -->
# Key bindings

The glyphpad core binds no keys. It exposes commands, context keys and raw input hooks, and leaves the keymap to a binding layer. `@glyphpad/keys` is that layer: a standalone keybinding library with VS Code's `keybindings.json` format, when-clauses, chords, layers and platform-specific keys, which matches a keystroke without allocating.

It works with any DOM element, not just the editor, so the same keymap can drive your app's menus and panels.

## Binding the editor

```ts
import { EditorState, EditorView, inputHooks } from 'glyphpad';
import { basicSetup } from 'glyphpad/basic-setup';
import { createKeymap, type Binding } from '@glyphpad/keys';
import { keymapHooks } from '@glyphpad/keys/editor';

const bindings: Binding[] = [
  { key: 'mod+d', command: 'editor.selectNextOccurrence', when: 'editorTextFocus' },
  { key: 'alt+up', command: 'editor.moveLineUp', when: 'editorTextFocus && !readOnly' },
  { key: 'alt+down', command: 'editor.moveLineDown', when: 'editorTextFocus && !readOnly' },
  { key: 'mod+/', command: 'editor.toggleLineComment', when: 'editorTextFocus && !readOnly' },
  { key: 'mod+f', command: 'search.openPanel' },
  { key: 'escape', command: 'search.closePanel', when: 'searchPanelOpen' },
  { key: 'f12', command: 'lsp.goToDefinition', when: 'editorTextFocus' },
];

const keymap = createKeymap({ bindings });

const view = new EditorView({
  parent: document.getElementById('editor')!,
  state: EditorState.create({ doc: '', extensions: [basicSetup, inputHooks.of(keymapHooks(keymap))] }),
});
```

`keymapHooks` runs the keymap inside the editor's input hooks: it evaluates when-clauses against `view.context` and runs matches with `view.exec`. A command that returns `false` (nothing to do) lets the keystroke fall through to the next matching binding and then to the browser.

The demo app ships a full [VS Code keymap](https://github.com/mako-taco/glyphpad/blob/main/apps/demo/src/keymap/vscode-keymap.ts) as plain data, covering every built-in command. Copy it as a starting point.

## Bindings

A binding is plain data, compatible with VS Code's `keybindings.json`:

| Field | Meaning |
|---|---|
| `key` | The keystroke or chord sequence, or per-platform keys |
| `command` | Command id. `-id` removes earlier bindings of `id` (with the same key and when-clause, if given) |
| `when` | A when-clause; the binding applies only while it's true |
| `args` | Passed to the command |
| `priority` | Higher wins among bindings of the same keystroke; default 0 |
| `repeat` | Run on auto-repeat; default true |
| `preventDefault` | Call `preventDefault` and `stopPropagation` on a match; default true |

### Key syntax

- Modifiers: `ctrl`, `shift`, `alt` (also `option`), `cmd` (also `meta`, `win`, `super`), `altgr`, and `mod`, which is Cmd on macOS and Ctrl elsewhere.
- Keys: letters, digits, punctuation (`/`, `[`, `` ` ``), `f1` to `f24`, and `enter`, `escape`, `tab`, `backspace`, `delete`, `insert`, `home`, `end`, `pageup`, `pagedown`, `up`, `down`, `left`, `right`, `space`.
- Chords: separate keystrokes with a space, `ctrl+k ctrl+c`.
- Physical keys: `[KeyZ]` matches the key's position whatever the layout, for layout-independent bindings like Vim's. `createKeymap({ dispatch: 'code' })` makes every character binding physical, like VS Code's `keyboard.dispatch` setting.
- Modifier taps: `shift shift` (Shift pressed twice).

Per-platform keys:

```ts
import type { Binding } from '@glyphpad/keys';

const wordLeft: Binding = { key: { mac: 'alt+left', default: 'ctrl+left' }, command: 'editor.cursorWordLeft', when: 'editorTextFocus' };
const lineStart: Binding = { key: { mac: 'cmd+left' }, command: 'editor.cursorLineStart' }; // macOS only
```

### When-clauses

When-clauses use VS Code's syntax: `&&`, `||`, `!`, `==`, `!=`, `<`, `<=`, `>`, `>=`, `=~ /regex/flags`, `in`, `not in` and parentheses. They're compiled to bytecode once (no `eval`, so they're safe under a strict Content Security Policy) and evaluated without allocating.

```text
editorTextFocus && !readOnly
searchInputFocus || searchPanelOpen
editorTextFocus && languageId == 'typescript'
cursorCount > 1
```

The editor's context keys are listed in [Usage](usage.md#context-keys); plugins add their own (see [Writing plugins](plugins.md#context-keys)). In development builds, the library warns about when-clauses that name keys the context never declared, which catches typos.

## Layers and user bindings

A keymap has ordered layers, `default`, `extension` and `user` unless you pass `layers`, and later layers win. Put your app's defaults in `default`, plugin bindings in `extension`, and the user's customizations in `user`:

```ts
import { createKeymap, type Binding } from '@glyphpad/keys';
declare const defaults: Binding[];

const keymap = createKeymap({ bindings: defaults });
const saved = JSON.parse(localStorage.getItem('keybindings') ?? '[]') as Binding[];
keymap.setLayer('user', saved);

// A user removes a default and rebinds it.
keymap.setLayer('user', [
  { key: 'mod+d', command: '-editor.selectNextOccurrence' },
  { key: 'mod+shift+d', command: 'editor.selectNextOccurrence', when: 'editorTextFocus' },
]);
```

`keymap.add(bindings, layer)` returns a handle for `keymap.remove(handle)`, for plugins that add bindings at run time. `keymap.onChange(fn)` fires after any change.

## Building shortcut UIs

The keymap can answer the questions a command palette or shortcut editor asks:

```ts
import { createKeymap, formatKey, record } from '@glyphpad/keys';
declare const keymap: ReturnType<typeof createKeymap>;
declare const input: HTMLElement;

// The shortcut shown next to a command in a menu: ⌘D on macOS, Ctrl+D elsewhere.
const [first] = keymap.lookup('editor.selectNextOccurrence');
const label = first ? formatKey(first, keymap.platform) : '';

// Bindings that clash.
for (const c of keymap.conflicts()) console.warn(c.kind, c.key, c.bindings.map((b) => b.command));

// Record the next keystroke for a "press the new shortcut" field.
const key = await record(keymap, input); // 'ctrl+shift+k'
```

`keymap.explain(event, context)` lists every binding of a keystroke and why each did or didn't match, for debugging.

## Outside the editor

`attach` makes any element a key scope. Scopes nest: keydowns bubble from the innermost scope outward, and a match stops propagation, so inner scopes win.

```ts
import { attach, createContext, createKeymap } from '@glyphpad/keys';
import type { EditorView } from 'glyphpad';
declare let view: EditorView | null;
declare function openPalette(): void;

const appKeys = createKeymap({ bindings: [{ key: 'mod+shift+p', command: 'app.showCommands' }, { key: 'f1', command: 'app.showCommands' }] });

const context = createContext({ sidebarVisible: true });
const detach = attach(appKeys, window, {
  context: { get: (name) => view?.context.get(name) ?? context.get(name) },
  run: (command, args) => {
    if (command === 'app.showCommands') return openPalette(), true;
    return view?.exec(command, args) ?? false;
  },
  chordTimeout: 0,
});
```

Dispatch options: `context` (anything with `get(name)`), `run(command, args, event, match)`, `chordTimeout` (ms a chord waits for its next key; 0 waits forever, the default), `ambiguityTimeout` (when both `g` and `g g` are bound, `g` runs after this many ms; default 1000), `tapWindow` for modifier taps, `onUnmatched` (`'swallow'` or `'replay'` a key that breaks a pending chord) and `onPending`, which reports a pending chord for a status-bar hint such as "(Ctrl+K) was pressed. Waiting for the next key…".

## Without @glyphpad/keys

Any binding layer can drive the editor, because it only needs `view.exec` and `view.context`. A Vim mode or your app's existing shortcut system can use `inputHooks` directly (see [Writing plugins](plugins.md#input)).
