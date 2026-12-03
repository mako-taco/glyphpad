import { commands, commentTokens, inputHooks, type CommandInfo, type EditorView, type Extension } from '../../../../packages/core/src/index.js';
import { keymapHooks } from '../../../../packages/keys/src/editor.js';
import { attach, createKeymap, formatKey, type Binding, type Keymap, type PendingChord } from '../../../../packages/keys/src/index.js';
import { KeybindingEditor } from './keybinding-editor.js';
import { CommandPalette } from './palette.js';
import { vscodeKeymap } from './vscode-keymap.js';

// The demo's binding layer: @glyphpad/keys with the VS Code keymap in the default layer and the
// user's keybindings.json (localStorage) in the user layer, running inside the editor through
// `inputHooks`, plus a window scope so the palette keys work with the editor unfocused.

const USER_KEY = 'glyphpad.keybindings';

/** Commands the demo shell registers (public ids, so bindings may target them). */
export const demoCommandIds = ['demo.showCommands', 'demo.openKeybindings'] as const;

export class Shell {
  readonly keymap: Keymap = createKeymap({ bindings: vscodeKeymap });
  readonly palette: CommandPalette;
  readonly keybindings: KeybindingEditor;
  readonly extensions: Extension;
  private _view: EditorView | null = null;

  constructor(private readonly _status: HTMLElement) {
    this.palette = new CommandPalette(this.keymap, () => this._view);
    const user = loadUserBindings();
    this.keybindings = new KeybindingEditor(this.keymap, () => this._view, user, saveUserBindings);
    const demoCommands: CommandInfo[] = [
      { id: 'demo.showCommands', title: 'Show All Commands', category: 'demo', run: () => (this.palette.open(), true) },
      { id: 'demo.openKeybindings', title: 'Open Keyboard Shortcuts', category: 'demo', run: () => (this.keybindings.open(), true) },
    ];
    this.extensions = [
      inputHooks.of(keymapHooks(this.keymap, { onPending: (p) => this._pending(p) })),
      commands.of(demoCommands),
      commentTokens.of({ line: '//' }),
    ];
    this.keymap.setLayer('user', user);
    attach(this.keymap, window, {
      context: { get: (name) => this._view?.context.get(name) },
      run: (command, args) => this._view?.exec(command, args) ?? false,
    });
  }

  set view(view: EditorView | null) {
    this._view = view;
  }

  private _pending(p: Readonly<PendingChord>): void {
    this._status.textContent = p.length ? `(${formatKey(p.format(), this.keymap.platform)}) was pressed. Waiting for the next key…` : '';
  }
}

function saveUserBindings(user: readonly Binding[]): void {
  try {
    localStorage.setItem(USER_KEY, JSON.stringify(user));
  } catch {
    // Storage can be full or disabled; the bindings still apply for this session.
  }
}

function loadUserBindings(): Binding[] {
  try {
    const json = localStorage.getItem(USER_KEY);
    const list: unknown = json ? JSON.parse(json) : [];
    return Array.isArray(list) ? (list as Binding[]).filter((b) => b && typeof b.command === 'string' && b.key !== undefined) : [];
  } catch {
    return [];
  }
}
