import { createDispatcher, type ContextSource, type Dispatcher, type DispatchOptions, type KeyEventLike, type Keymap, type MatchInfo } from './index.js';

// `@glyphpad/keys/editor`: runs a keymap inside the editor's `inputHooks`, so it sees keys after
// the core's IME guard and before native editing. Pass the result to `inputHooks.of(...)`. The
// types below are the parts of glyphpad's EditorView and InputHooks it uses, so there is no
// dependency on the editor package, not even a type-only one.

/** The parts of glyphpad's `EditorView` the adapter uses. */
export interface EditorView {
  readonly context: ContextSource;
  exec(command: string, args?: unknown): boolean;
}

/** The parts of glyphpad's `InputHooks` the adapter fills. */
export interface KeymapInputHooks {
  keydown(event: KeyboardEvent, view: EditorView): boolean;
  keyup(event: KeyboardEvent, view: EditorView): boolean;
  blur(event: FocusEvent, view: EditorView): void;
}

export interface EditorKeymapOptions extends Omit<DispatchOptions, 'run' | 'context'> {
  /** Runs a matched command. Default: `view.exec(command, args)`. */
  readonly run?: (view: EditorView, command: string, args: unknown, event: KeyEventLike, match: Readonly<MatchInfo>) => boolean | void;
}

/** Input hooks that dispatch `keymap` for each view, with `view.context` as the when-clause source. */
export function keymapHooks(keymap: Keymap, options: EditorKeymapOptions = {}): KeymapInputHooks {
  const scopes = new WeakMap<EditorView, Dispatcher>();
  const scope = (view: EditorView): Dispatcher => {
    let d = scopes.get(view);
    if (!d) {
      const run = options.run;
      d = createDispatcher(keymap, {
        ...options,
        context: view.context,
        run: run ? (c, a, e, m) => run(view, c, a, e, m) : (c, a) => view.exec(c, a),
      });
      scopes.set(view, d);
    }
    return d;
  };
  return {
    keydown: (e, view) => scope(view).keydown(e),
    keyup: (e, view) => scope(view).keyup(e),
    blur: (_e, view) => scopes.get(view)?.reset(),
  };
}
