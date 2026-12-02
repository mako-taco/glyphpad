import type { CommandInfo, EditorView } from '../../../../packages/core/src/index.js';
import { attach, createKeymap, formatKey, type Keymap } from '../../../../packages/keys/src/index.js';

/** Subsequence match score (higher is better), or -1. Word starts and runs score extra. */
export function fuzzyScore(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) return 100 + (at === 0 || t[at - 1] === ' ' || t[at - 1] === '.' ? 50 : 0) - t.length * 0.01;
  let score = 0;
  let ti = 0;
  let run = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const i = t.indexOf(q[qi]!, ti);
    if (i < 0) return -1;
    run = i === ti ? run + 1 : 0;
    score += 1 + run * 2 + (i === 0 || t[i - 1] === ' ' || t[i - 1] === '.' ? 3 : 0);
    ti = i + 1;
  }
  return score - t.length * 0.01;
}

interface Item {
  readonly info: CommandInfo;
  readonly label: string;
  readonly shortcut: string;
}

/** The command palette: every command from `view.commands.list()`, with shortcuts from `keymap.lookup`. */
export class CommandPalette {
  readonly dom: HTMLDivElement;
  private readonly _input: HTMLInputElement;
  private readonly _list: HTMLUListElement;
  private _items: Item[] = [];
  private _shown: Item[] = [];
  private _active = 0;

  constructor(
    private readonly _keymap: Keymap,
    private readonly _view: () => EditorView | null,
  ) {
    const dom = (this.dom = document.createElement('div'));
    dom.className = 'palette';
    dom.hidden = true;
    dom.setAttribute('role', 'dialog');
    dom.setAttribute('aria-label', 'Command palette');
    this._input = document.createElement('input');
    this._input.placeholder = 'Type a command';
    this._input.setAttribute('aria-controls', 'palette-list');
    this._list = document.createElement('ul');
    this._list.id = 'palette-list';
    this._list.setAttribute('role', 'listbox');
    dom.append(this._input, this._list);
    document.body.append(dom);
    this._input.addEventListener('input', () => this._filter());
    this._input.addEventListener('blur', () => setTimeout(() => document.activeElement !== this._input && this.close(false), 0));
    this._list.addEventListener('mousedown', (e) => {
      const li = (e.target as HTMLElement).closest('li');
      if (!li) return;
      e.preventDefault();
      this._run(Number(li.dataset.i));
    });
    // The palette is its own (inner) scope, so these win over the editor and window bindings.
    const keys = createKeymap({
      platform: this._keymap.platform,
      bindings: [
        { key: 'up', command: 'up' },
        { key: 'down', command: 'down' },
        { key: 'enter', command: 'run' },
        { key: 'escape', command: 'close' },
      ],
    });
    attach(keys, dom, {
      run: (command) => {
        if (command === 'up' || command === 'down') this._move(command === 'up' ? -1 : 1);
        else if (command === 'run') this._run(this._active);
        else this.close(true);
      },
    });
  }

  get isOpen(): boolean {
    return !this.dom.hidden;
  }

  open(): void {
    const view = this._view();
    if (!view) return;
    const platform = this._keymap.platform;
    this._items = view.commands
      .list()
      .map((info) => {
        const bound = this._keymap.lookup(info.id)[0];
        return { info, label: `${info.category[0]!.toUpperCase()}${info.category.slice(1)}: ${info.title}`, shortcut: bound ? formatKey(bound, platform) : '' };
      })
      .sort((a, b) => a.label.localeCompare(b.label));
    this.dom.hidden = false;
    this._input.value = '';
    this._filter();
    this._input.focus();
  }

  close(refocus: boolean): void {
    if (this.dom.hidden) return;
    this.dom.hidden = true;
    if (refocus) this._view()?.focus();
  }

  private _filter(): void {
    const q = this._input.value.trim();
    this._shown = this._items
      .map((item) => ({ item, score: Math.max(fuzzyScore(q, item.label), fuzzyScore(q, item.info.id)) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);
    this._active = 0;
    this._render();
  }

  private _render(): void {
    const view = this._view();
    this._list.replaceChildren(
      ...this._shown.slice(0, 200).map((item, i) => {
        const li = document.createElement('li');
        li.dataset.i = String(i);
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', String(i === this._active));
        if (view && !view.commands.isEnabled(item.info.id)) li.classList.add('disabled');
        const label = document.createElement('span');
        label.textContent = item.label;
        const id = document.createElement('code');
        id.textContent = item.info.id;
        const kbd = document.createElement('kbd');
        kbd.textContent = item.shortcut;
        li.append(label, id, kbd);
        return li;
      }),
    );
    this._list.children[this._active]?.scrollIntoView({ block: 'nearest' });
  }

  private _move(d: number): void {
    if (this._shown.length === 0) return;
    this._active = (this._active + d + this._shown.length) % this._shown.length;
    this._render();
  }

  private _run(i: number): void {
    const item = this._shown[i];
    this.close(true);
    if (item) this._view()?.exec(item.info.id);
  }
}
