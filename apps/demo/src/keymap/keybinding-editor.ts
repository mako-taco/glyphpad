import type { EditorView } from '../../../../packages/core/src/index.js';
import { attach, createKeymap, formatKey, type Binding, type Keymap, type ResolvedBinding } from '../../../../packages/keys/src/index.js';
import { fuzzyScore } from './palette.js';

// The keybinding editor (plan §12): every command with its bindings, search by title, id or key,
// recording a new key into the user layer, conflict warnings, and export as keybindings.json.

interface Row {
  readonly id: string;
  readonly title: string;
  readonly bindings: readonly ResolvedBinding[];
}

export class KeybindingEditor {
  readonly dom: HTMLDivElement;
  private readonly _search: HTMLInputElement;
  private readonly _table: HTMLTableSectionElement;
  private readonly _note: HTMLDivElement;
  private _rows: Row[] = [];
  private _recording = false;

  constructor(
    private readonly _keymap: Keymap,
    private readonly _view: () => EditorView | null,
    /** The user layer as keybindings.json entries; the editor replaces it on every change. */
    private _user: Binding[],
    private readonly _save: (user: readonly Binding[]) => void,
  ) {
    const dom = (this.dom = document.createElement('div'));
    dom.className = 'palette keybindings';
    dom.hidden = true;
    dom.setAttribute('role', 'dialog');
    dom.setAttribute('aria-label', 'Keyboard shortcuts');
    const bar = document.createElement('div');
    bar.className = 'kb-bar';
    this._search = document.createElement('input');
    this._search.placeholder = 'Search commands or keys';
    this._search.addEventListener('input', () => this._render());
    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.textContent = 'Export keybindings.json';
    exportBtn.addEventListener('click', () => this._export());
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.addEventListener('click', () => this.close());
    bar.append(this._search, exportBtn, close);
    this._note = document.createElement('div');
    this._note.className = 'kb-note';
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (const h of ['Command', 'Keybinding', 'When', 'Source', '']) head.appendChild(document.createElement('th')).textContent = h;
    this._table = table.createTBody();
    const scroll = document.createElement('div');
    scroll.className = 'kb-scroll';
    scroll.append(table);
    dom.append(bar, this._note, scroll);
    document.body.append(dom);
    const keys = createKeymap({ platform: _keymap.platform, bindings: [{ key: 'escape', command: 'close' }] });
    attach(keys, dom, { run: () => (this._recording ? false : (this.close(), true)) });
  }

  get isOpen(): boolean {
    return !this.dom.hidden;
  }

  open(): void {
    const view = this._view();
    if (!view) return;
    this._rows = view.commands
      .list()
      .map((info) => ({ id: info.id, title: `${info.category[0]!.toUpperCase()}${info.category.slice(1)}: ${info.title}`, bindings: this._keymap.lookup(info.id) }))
      .sort((a, b) => a.title.localeCompare(b.title));
    this.dom.hidden = false;
    this._note.textContent = '';
    this._render();
    this._search.focus();
  }

  close(): void {
    if (this.dom.hidden) return;
    this.dom.hidden = true;
    this._view()?.focus();
  }

  private _refresh(): void {
    this._rows = this._rows.map((r) => ({ ...r, bindings: this._keymap.lookup(r.id) }));
    this._render();
  }

  private _render(): void {
    const q = this._search.value.trim();
    const platform = this._keymap.platform;
    const rows = this._rows
      .map((row) => {
        const keys = row.bindings.map((b) => formatKey(b, platform)).join(' ');
        return { row, score: Math.max(fuzzyScore(q, row.title), fuzzyScore(q, row.id), q && keys.toLowerCase().includes(q.toLowerCase()) ? 200 : -1) };
      })
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score || a.row.title.localeCompare(b.row.title))
      .slice(0, 300);
    this._table.replaceChildren();
    for (const { row } of rows) {
      const list = row.bindings.length > 0 ? row.bindings : [null];
      list.forEach((b, i) => {
        const tr = this._table.insertRow();
        tr.dataset.command = row.id;
        const name = tr.insertCell();
        if (i === 0) {
          name.textContent = row.title;
          name.appendChild(document.createElement('code')).textContent = row.id;
        }
        tr.insertCell().appendChild(document.createElement('kbd')).textContent = b ? formatKey(b, platform) : '';
        tr.insertCell().textContent = b?.when ?? '';
        tr.insertCell().textContent = b ? (b.layer === 'user' ? 'User' : 'Default') : '';
        const actions = tr.insertCell();
        if (i === 0) actions.append(this._button('Add key', () => void this._record(row, null)));
        if (b) actions.append(this._button(b.layer === 'user' ? 'Remove' : 'Change', () => void (b.layer === 'user' ? this._remove(b) : this._record(row, b))));
      });
    }
  }

  private _button(label: string, run: () => void): HTMLButtonElement {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.addEventListener('click', run);
    return el;
  }

  /** Records the next keystroke; with `replace`, the default binding is removed in the user layer (`-command`). */
  private async _record(row: Row, replace: ResolvedBinding | null): Promise<void> {
    this._recording = true;
    this._note.textContent = `Press the new key for “${row.title}”…`;
    const key = await this._keymap.record(this.dom);
    this._recording = false;
    const when = replace?.when || undefined;
    const added: Binding[] = [{ key, command: row.id, ...(when ? { when } : {}) }];
    if (replace) added.push({ key: replace.key, command: `-${row.id}`, ...(when ? { when } : {}) });
    this._user = [...this._user, ...added];
    this._apply();
    const conflicts = this._keymap.conflicts().filter((c) => c.key === key && c.bindings.some((b) => b.command === row.id));
    const others = [...new Set(conflicts.flatMap((c) => c.bindings.map((b) => b.command)).filter((c) => c !== row.id))];
    this._note.textContent = others.length
      ? `${formatKey(key, this._keymap.platform)} is also bound to ${others.join(', ')}; the user binding wins where both apply.`
      : `Bound ${formatKey(key, this._keymap.platform)} to ${row.id}.`;
    this._note.classList.toggle('warn', others.length > 0);
  }

  private _remove(b: ResolvedBinding): void {
    this._user = this._user.filter((u) => !(u.command === b.command && u.key === b.key && (u.when ?? '') === b.when));
    this._apply();
    this._note.textContent = `Removed ${formatKey(b, this._keymap.platform)} from ${b.command}.`;
    this._note.classList.remove('warn');
  }

  private _apply(): void {
    this._keymap.setLayer('user', this._user);
    this._save(this._user);
    this._refresh();
    // The rows were rebuilt, so the button that had focus is gone.
    this._search.focus();
  }

  private _export(): void {
    const json = `${JSON.stringify(this._user, null, 2)}\n`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    a.download = 'keybindings.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 0);
    this._note.textContent = `Exported ${this._user.length} user binding${this._user.length === 1 ? '' : 's'}.`;
  }
}
