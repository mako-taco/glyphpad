// glyphpad/search (plan §8.9): search and replace with a panel (regex, case, whole word, in
// selection), match highlighting and commands. Like every built-in it binds no keys: it registers
// `search.*` commands and the `searchPanelOpen` / `searchInputFocus` context keys for a binding layer.
// Matches don't span lines.
import { type Panel, panels, showPanel } from './panel.js';
import {
  type CommandInfo,
  type CommandTarget,
  commands,
  contextKey,
  type EditorState,
  type EditorView,
  type Extension,
  type LayerSink,
  parseColor,
  renderLayer,
  type RenderLayer,
  SelectionBuilder,
  SelectionSet,
  type StateCommand,
  StateEffectType,
  StateField,
  type ViewUpdate,
} from './index.js';

export interface SearchQueryConfig {
  readonly search: string;
  readonly caseSensitive?: boolean;
  readonly regexp?: boolean;
  readonly wholeWord?: boolean;
  /** Only search inside the selection that was current when this was set (`[from, to]` pairs). */
  readonly inSelection?: readonly number[] | null;
  readonly replace?: string;
}

const WORD = '[\\p{L}\\p{N}\\p{M}_]';

/** A search query; immutable. `valid` is false for an empty search or a bad regular expression. */
export class SearchQuery {
  readonly search: string;
  readonly caseSensitive: boolean;
  readonly regexp: boolean;
  readonly wholeWord: boolean;
  readonly inSelection: readonly number[] | null;
  readonly replace: string;
  readonly valid: boolean;
  /** @internal Global, sticky-free regular expression for one line. */
  readonly re: RegExp | null;

  constructor(config: SearchQueryConfig) {
    this.search = config.search;
    this.caseSensitive = config.caseSensitive === true;
    this.regexp = config.regexp === true;
    this.wholeWord = config.wholeWord === true;
    this.inSelection = config.inSelection ?? null;
    this.replace = config.replace ?? '';
    let re: RegExp | null = null;
    if (this.search.length > 0) {
      let src = this.regexp ? this.search : this.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (this.wholeWord) src = `(?<!${WORD})(?:${src})(?!${WORD})`;
      try {
        re = new RegExp(src, this.caseSensitive ? 'gu' : 'giu');
      } catch {
        re = null;
      }
    }
    this.re = re;
    this.valid = re !== null;
  }

  eq(other: SearchQuery): boolean {
    return (
      this.search === other.search &&
      this.caseSensitive === other.caseSensitive &&
      this.regexp === other.regexp &&
      this.wholeWord === other.wholeWord &&
      this.replace === other.replace &&
      sameRanges(this.inSelection, other.inSelection)
    );
  }

  with(config: Partial<SearchQueryConfig>): SearchQuery {
    return new SearchQuery({ ...this, ...config });
  }

  /** @cold The replacement for a match (`$1`, `$&` and `$$` expand with `regexp`). */
  replacement(match: string): string {
    if (!this.regexp || !this.re) return this.replace;
    const re = new RegExp(this.re.source, this.re.flags.replace('g', ''));
    return match.replace(re, this.replace);
  }
}

function sameRanges(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface SearchState {
  readonly query: SearchQuery;
  readonly open: boolean;
}

/** Sets the query (from the panel or a command). */
export const setSearchQuery = StateEffectType.define<SearchQuery>({ name: 'setSearchQuery' });
/** Opens (true) or closes (false) the panel. */
export const toggleSearchPanel = StateEffectType.define<boolean>({ name: 'toggleSearchPanel' });

const EMPTY = new SearchQuery({ search: '' });

export const searchState: StateField<SearchState> = StateField.define<SearchState>({
  name: 'search',
  create: () => ({ query: EMPTY, open: false }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setSearchQuery)) value = { query: e.value, open: value.open };
      else if (e.is(toggleSearchPanel)) value = { query: value.query, open: e.value };
    }
    return value;
  },
});

/** The current query of a state, or the empty query without `search()`. */
export function getSearchQuery(state: EditorState): SearchQuery {
  return state.field(searchState, false)?.query ?? EMPTY;
}

/** Whether the search panel is open. */
export function searchPanelOpen(state: EditorState): boolean {
  return state.field(searchState, false)?.open === true;
}

// --- Matching --------------------------------------------------------------------------------------

/** @cold Calls `fn(from, to)` for each match in `[from, to)`, line by line, until it returns false. */
export function forEachMatch(state: EditorState, query: SearchQuery, from: number, to: number, fn: (from: number, to: number) => boolean | void): void {
  const re = query.re;
  if (!re) return;
  const doc = state.doc;
  const sel = query.inSelection;
  const last = doc.lineNumberAt(to);
  for (let l = doc.lineNumberAt(from); l <= last; l++) {
    const start = doc.lineStart(l);
    const text = doc.sliceString(start, doc.lineEnd(l));
    re.lastIndex = Math.max(0, from - start);
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const a = start + m.index;
      const b = a + m[0].length;
      if (b > to || (b === a && a >= to)) break;
      if (m[0].length === 0) re.lastIndex++;
      if (sel && !insideRanges(sel, a, b)) continue;
      if (fn(a, b) === false) return;
    }
  }
}

function insideRanges(ranges: readonly number[], a: number, b: number): boolean {
  for (let i = 0; i < ranges.length; i += 2) if (a >= ranges[i]! && b <= ranges[i + 1]!) return true;
  return false;
}

let foundFrom = -1;
let foundTo = -1;

/** @cold The first match at or after `pos` (wrapping); sets `foundFrom` / `foundTo`. */
function nextMatch(state: EditorState, query: SearchQuery, pos: number): boolean {
  foundFrom = -1;
  const take = (a: number, b: number): boolean => {
    // An empty match at the start position would never move the cursor.
    if (a === pos && b === pos && pos !== 0) return true;
    foundFrom = a;
    foundTo = b;
    return false;
  };
  forEachMatch(state, query, pos, state.doc.length, take);
  if (foundFrom < 0) forEachMatch(state, query, 0, Math.min(state.doc.length, pos), take);
  return foundFrom >= 0;
}

/** @cold The last match that ends at or before `pos` (wrapping). */
function prevMatch(state: EditorState, query: SearchQuery, pos: number): boolean {
  const doc = state.doc;
  foundFrom = -1;
  // Search line by line backwards, keeping the last match of the nearest line.
  let done = false;
  for (let pass = 0; pass < 2 && !done; pass++) {
    const first = pass === 0 ? doc.lineNumberAt(pos) : doc.lineCount - 1;
    const stop = pass === 0 ? 0 : doc.lineNumberAt(pos);
    for (let l = first; l >= stop && !done; l--) {
      const start = doc.lineStart(l);
      const end = pass === 0 && l === first ? pos : doc.lineEnd(l);
      forEachMatch(state, query, start, end, (a, b) => {
        if (pass === 1 && b <= pos && l === stop) return;
        foundFrom = a;
        foundTo = b;
      });
      done = foundFrom >= 0;
    }
  }
  return foundFrom >= 0;
}

// --- Commands --------------------------------------------------------------------------------------

function select(target: CommandTarget, from: number, to: number, userEvent: string): void {
  target.dispatch(target.state.update({ selection: SelectionSet.range(from, to), userEvent, scrollIntoView: true }));
}

/** Selects the next match after the main selection, wrapping at the end. */
export const findNext: StateCommand = (target) => {
  const state = target.state;
  const query = getSearchQuery(state);
  if (!query.valid) return false;
  const sel = state.selection;
  if (!nextMatch(state, query, sel.to(sel.main))) return false;
  select(target, foundFrom, foundTo, 'select.search');
  return true;
};

/** Selects the previous match before the main selection, wrapping at the start. */
export const findPrevious: StateCommand = (target) => {
  const state = target.state;
  const query = getSearchQuery(state);
  if (!query.valid) return false;
  const sel = state.selection;
  if (!prevMatch(state, query, sel.from(sel.main))) return false;
  select(target, foundFrom, foundTo, 'select.search');
  return true;
};

/** Selects every match. */
export const selectMatches: StateCommand = (target) => {
  const state = target.state;
  const query = getSearchQuery(state);
  if (!query.valid) return false;
  const out = new SelectionBuilder();
  forEachMatch(state, query, 0, state.doc.length, (a, b) => {
    out.add(a, b);
  });
  if (out.count === 0) return false;
  target.dispatch(state.update({ selection: out.finish(0), userEvent: 'select.search.matches' }));
  return true;
};

/** Replaces the selected match and selects the next one; without a selected match, finds it first. */
export const replaceNext: StateCommand = (target) => {
  const state = target.state;
  const query = getSearchQuery(state);
  if (!query.valid || state.readOnly) return false;
  const sel = state.selection;
  const from = sel.from(sel.main);
  const to = sel.to(sel.main);
  let hit = false;
  forEachMatch(state, query, from, to, (a, b) => {
    hit = a === from && b === to;
    return false;
  });
  if (!hit) return findNext(target);
  const insert = query.replacement(state.sliceDoc(from, to));
  const after = state.update({ changes: { from, to, insert }, userEvent: 'input.replace' });
  const next = after.state;
  if (nextMatch(next, query, from + insert.length)) {
    target.dispatch(state.update({ changes: { from, to, insert }, selection: SelectionSet.range(foundFrom, foundTo), userEvent: 'input.replace', scrollIntoView: true }));
  } else target.dispatch(after);
  return true;
};

/** Replaces every match, as one undo step. */
export const replaceAll: StateCommand = (target) => {
  const state = target.state;
  const query = getSearchQuery(state);
  if (!query.valid || state.readOnly) return false;
  const changes: { from: number; to: number; insert: string }[] = [];
  forEachMatch(state, query, 0, state.doc.length, (a, b) => {
    changes.push({ from: a, to: b, insert: query.replacement(state.sliceDoc(a, b)) });
  });
  if (changes.length === 0) return false;
  target.dispatch(state.update({ changes, userEvent: 'input.replace.all' }));
  return true;
};

/** Opens the panel, seeding the search with the selected text when it is on one line. */
export const openSearchPanel: StateCommand = (target) => {
  const state = target.state;
  if (state.field(searchState, false) === undefined) return false;
  const sel = state.selection;
  const from = sel.from(sel.main);
  const to = sel.to(sel.main);
  let query = getSearchQuery(state);
  if (from < to && state.doc.lineNumberAt(from) === state.doc.lineNumberAt(to)) query = query.with({ search: state.sliceDoc(from, to), inSelection: null });
  target.dispatch(state.update({ effects: [setSearchQuery.of(query), toggleSearchPanel.of(true), focusSearch.of(null)] }));
  return true;
};

/** Closes the panel; the editor takes focus back if the panel had it. */
export const closeSearchPanel: StateCommand = (target) => {
  if (!searchPanelOpen(target.state)) return false;
  target.dispatch(target.state.update({ effects: toggleSearchPanel.of(false) }));
  return true;
};

/** Flips one option of the query. */
function toggleOption(key: 'caseSensitive' | 'regexp' | 'wholeWord'): StateCommand {
  return (target) => {
    const q = getSearchQuery(target.state);
    target.dispatch(target.state.update({ effects: setSearchQuery.of(q.with({ [key]: !q[key] })) }));
    return true;
  };
}

/** Limits the search to the current selection, or lifts the limit. */
export const toggleFindInSelection: StateCommand = (target) => {
  const state = target.state;
  const q = getSearchQuery(state);
  let ranges: number[] | null = null;
  if (!q.inSelection) {
    ranges = [];
    const sel = state.selection;
    for (let i = 0; i < sel.count; i++) if (!sel.isEmpty(i)) ranges.push(sel.from(i), sel.to(i));
    if (ranges.length === 0) return false;
  }
  target.dispatch(state.update({ effects: setSearchQuery.of(q.with({ inSelection: ranges })) }));
  return true;
};

/** Focuses the search input (sent with `openSearchPanel`). */
const focusSearch = StateEffectType.define<null>({ name: 'focusSearch' });

/** The `search.*` commands `search()` registers. */
export const searchCommands: readonly CommandInfo[] = [
  { id: 'search.openPanel', title: 'Find', category: 'search', run: openSearchPanel },
  { id: 'search.closePanel', title: 'Close Find', category: 'search', run: closeSearchPanel },
  { id: 'search.findNext', title: 'Find Next', category: 'search', run: findNext },
  { id: 'search.findPrevious', title: 'Find Previous', category: 'search', run: findPrevious },
  { id: 'search.selectMatches', title: 'Select All Matches', category: 'search', run: selectMatches },
  { id: 'search.replaceNext', title: 'Replace', category: 'search', run: replaceNext },
  { id: 'search.replaceAll', title: 'Replace All', category: 'search', run: replaceAll },
  { id: 'search.toggleCaseSensitive', title: 'Toggle Match Case', category: 'search', run: toggleOption('caseSensitive') },
  { id: 'search.toggleRegexp', title: 'Toggle Regular Expression', category: 'search', run: toggleOption('regexp') },
  { id: 'search.toggleWholeWord', title: 'Toggle Match Whole Word', category: 'search', run: toggleOption('wholeWord') },
  { id: 'search.toggleInSelection', title: 'Toggle Find in Selection', category: 'search', run: toggleFindInSelection },
];

// --- Highlighting ----------------------------------------------------------------------------------

/** Draws the visible matches; finds them again only when the state, query or visible lines change. */
class MatchLayer implements RenderLayer {
  readonly under = true;
  private _state: EditorState | null = null;
  private _first = -1;
  private _last = -1;
  private _pos = new Int32Array(256);
  private _count = 0;

  constructor(
    private readonly _color: number,
    private readonly _current: number,
  ) {}

  /** @hot With a cache hit it only emits rectangles. */
  build(view: EditorView, sink: LayerSink, first: number, last: number): void {
    const state = view.state;
    const s = state.field(searchState, false);
    if (!s || !s.open || !s.query.valid) return;
    if (state !== this._state || first !== this._first || last !== this._last) this._find(state, s.query, first, last); // mem-allow: matching slices lines only when the state or visible lines change
    const sel = state.selection;
    const mf = sel.from(sel.main);
    const mt = sel.to(sel.main);
    const pos = this._pos;
    for (let i = 0; i < this._count; i++) {
      const a = pos[i * 2]!;
      const b = pos[i * 2 + 1]!;
      sink.range(a, b === a ? a + 1 : b, a === mf && b === mt ? this._current : this._color);
    }
  }

  /** @cold */
  private _find(state: EditorState, query: SearchQuery, first: number, last: number): void {
    this._state = state;
    this._first = first;
    this._last = last;
    let n = 0;
    const doc = state.doc;
    forEachMatch(state, query, doc.lineStart(first), doc.lineEnd(last), (a, b) => {
      if (n * 2 + 2 > this._pos.length) {
        const grown = new Int32Array(this._pos.length * 2);
        grown.set(this._pos);
        this._pos = grown;
      }
      this._pos[n * 2] = a;
      this._pos[n * 2 + 1] = b;
      n++;
      return n < 10_000;
    });
    this._count = n;
  }
}

// --- Panel -----------------------------------------------------------------------------------------

/** Matches counted for the panel's "3 of 12"; bigger documents show only the current match. */
const COUNT_LIMIT_CHARS = 4_000_000;
const COUNT_LIMIT = 9_999;

const INPUT = 'font:inherit;padding:2px 4px;border:1px solid var(--gp-gutter);border-radius:2px;background:var(--gp-background);color:var(--gp-foreground);width:16em';
const BUTTON = 'font:inherit;padding:1px 6px;border:1px solid transparent;border-radius:2px;background:transparent;color:inherit;cursor:pointer';

class SearchPanel implements Panel {
  readonly dom: HTMLElement;
  readonly top = true;
  private readonly _find: HTMLInputElement;
  private readonly _replace: HTMLInputElement;
  private readonly _count: HTMLSpanElement;
  private readonly _toggles: Record<'caseSensitive' | 'regexp' | 'wholeWord' | 'inSelection', HTMLButtonElement>;
  private _query: SearchQuery;
  private _counted: EditorState | null = null;

  constructor(private readonly _view: EditorView) {
    const dom = document.createElement('div');
    dom.className = 'glyphpad-search';
    dom.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:4px 6px;border-bottom:1px solid var(--gp-gutter)';
    const input = (placeholder: string, name: string): HTMLInputElement => {
      const el = document.createElement('input');
      el.placeholder = placeholder;
      el.name = name;
      el.setAttribute('aria-label', placeholder);
      el.spellcheck = false;
      el.style.cssText = INPUT;
      el.addEventListener('input', () => this._commit());
      return el;
    };
    const exec = (cmd: StateCommand) => () => cmd(this._view);
    this._find = input('Find', 'search');
    this._replace = input('Replace', 'replace');
    this._count = document.createElement('span');
    this._count.style.cssText = 'min-width:6em;opacity:.75;padding:0 4px';
    this._toggles = {
      caseSensitive: button('Aa', 'Match Case', exec(toggleOption('caseSensitive'))),
      wholeWord: button('ab', 'Match Whole Word', exec(toggleOption('wholeWord'))),
      regexp: button('.*', 'Use Regular Expression', exec(toggleOption('regexp'))),
      inSelection: button('[ ]', 'Find in Selection', exec(toggleFindInSelection)),
    };
    this._toggles.wholeWord.style.textDecoration = 'underline';
    const row1 = document.createElement('div');
    row1.style.cssText = 'display:flex;align-items:center;gap:2px;width:100%';
    row1.append(
      this._find,
      this._toggles.caseSensitive,
      this._toggles.wholeWord,
      this._toggles.regexp,
      this._count,
      button('↑', 'Previous Match', exec(findPrevious)),
      button('↓', 'Next Match', exec(findNext)),
      button('All', 'Select All Matches', exec(selectMatches)),
      this._toggles.inSelection,
      button('×', 'Close', exec(closeSearchPanel)),
    );
    const row2 = document.createElement('div');
    row2.style.cssText = 'display:flex;align-items:center;gap:2px;width:100%';
    row2.append(this._replace, button('Replace', 'Replace', exec(replaceNext)), button('Replace All', 'Replace All', exec(replaceAll)));
    dom.append(row1, row2);
    this.dom = dom;
    this._query = getSearchQuery(_view.state);
    this._show();
  }

  mount(): void {
    this._find.focus();
    this._find.select();
  }

  update(u: ViewUpdate): void {
    for (const tr of u.transactions) {
      for (const e of tr.effects) {
        if (e.is(focusSearch)) this.mount();
      }
    }
    const q = getSearchQuery(u.state);
    if (q !== this._query) {
      this._query = q;
      this._show();
    } else if (u.docChanged || u.selectionSet) this._showCount();
  }

  destroy(): void {
    if (this.dom.contains(document.activeElement)) this._view.focus();
  }

  /** Whether an input of the panel has focus (the `searchInputFocus` key). */
  get inputFocused(): boolean {
    const a = document.activeElement;
    return a === this._find || a === this._replace;
  }

  private _commit(): void {
    const q = this._query.with({ search: this._find.value, replace: this._replace.value });
    if (q.eq(this._query)) return;
    this._query = q;
    this._view.dispatch({ effects: setSearchQuery.of(q) });
    this._showCount();
  }

  private _show(): void {
    const q = this._query;
    if (this._find.value !== q.search) this._find.value = q.search;
    if (this._replace.value !== q.replace) this._replace.value = q.replace;
    on(this._toggles.caseSensitive, q.caseSensitive);
    on(this._toggles.wholeWord, q.wholeWord);
    on(this._toggles.regexp, q.regexp);
    on(this._toggles.inSelection, q.inSelection !== null);
    this._find.style.outline = q.search.length > 0 && !q.valid ? '1px solid #e03030' : '';
    this._counted = null;
    this._showCount();
  }

  private _showCount(): void {
    const state = this._view.state;
    if (state === this._counted) return;
    this._counted = state;
    const q = this._query;
    if (!q.valid) {
      this._count.textContent = q.search.length > 0 ? 'Invalid' : '';
      return;
    }
    const sel = state.selection;
    const mf = sel.from(sel.main);
    const mt = sel.to(sel.main);
    if (state.doc.length > COUNT_LIMIT_CHARS) {
      this._count.textContent = '';
      return;
    }
    let n = 0;
    let current = 0;
    forEachMatch(state, q, 0, state.doc.length, (a, b) => {
      n++;
      if (a === mf && b === mt) current = n;
      return n < COUNT_LIMIT;
    });
    const total = n >= COUNT_LIMIT ? `${COUNT_LIMIT}+` : String(n);
    this._count.textContent = n === 0 ? 'No results' : current > 0 ? `${current} of ${total}` : `${total} found`;
  }
}

function button(label: string, title: string, run: () => void): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = label;
  el.title = title;
  el.style.cssText = BUTTON;
  el.addEventListener('mousedown', (e) => e.preventDefault());
  el.addEventListener('click', run);
  return el;
}

function on(el: HTMLButtonElement, v: boolean): void {
  el.setAttribute('aria-pressed', String(v));
  el.style.borderColor = v ? 'var(--gp-gutter)' : 'transparent';
  el.style.background = v ? 'var(--gp-selection)' : 'transparent';
}

const panelFor = new WeakMap<EditorView, SearchPanel>();

function createPanel(view: EditorView): Panel {
  const p = new SearchPanel(view);
  panelFor.set(view, p);
  return p;
}

export interface SearchConfig {
  /** CSS hex background of the matches. */
  readonly matchColor?: string;
  /** CSS hex background of the selected match. */
  readonly currentColor?: string;
}

/** @cold Search and replace: the state, the panel, match highlighting, `search.*` commands and context keys. */
export function search(config: SearchConfig = {}): Extension {
  return [
    searchState,
    panels,
    showPanel.from(searchState, (s) => (s.open ? createPanel : null)),
    renderLayer.of(new MatchLayer(parseColor(config.matchColor ?? '#f0a03059'), parseColor(config.currentColor ?? '#f0a030a6'))),
    commands.of(searchCommands),
    contextKey.of({ name: 'searchPanelOpen', type: 'boolean', description: 'The search panel is open', compute: (view) => searchPanelOpen(view.state) }),
    contextKey.of({
      name: 'searchInputFocus',
      type: 'boolean',
      description: 'An input of the search panel has focus',
      compute: (view) => searchPanelOpen(view.state) && (panelFor.get(view)?.inputFocused ?? false),
    }),
  ];
}
