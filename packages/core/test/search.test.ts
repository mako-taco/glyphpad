import { describe, expect, it } from 'vitest';
import { EditorState, SelectionSet, type Transaction } from '../src/index.js';
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  forEachMatch,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  searchPanelOpen,
  SearchQuery,
  selectMatches,
  setSearchQuery,
  toggleFindInSelection,
} from '../src/search.js';

function target(doc: string, selection = SelectionSet.cursor(0)) {
  const t = {
    state: EditorState.create({ doc, selection, extensions: search() }),
    dispatch(tr: Transaction) {
      t.state = tr.state;
    },
  };
  return t;
}

function setQuery(t: ReturnType<typeof target>, config: ConstructorParameters<typeof SearchQuery>[0]): void {
  t.dispatch(t.state.update({ effects: setSearchQuery.of(new SearchQuery(config)) }));
}

function matches(doc: string, config: ConstructorParameters<typeof SearchQuery>[0]): string[] {
  const state = EditorState.create({ doc });
  const out: string[] = [];
  forEachMatch(state, new SearchQuery(config), 0, doc.length, (a, b) => {
    out.push(`${a}-${b}`);
  });
  return out;
}

function sel(t: ReturnType<typeof target>): number[][] {
  const s = t.state.selection;
  const out: number[][] = [];
  for (let i = 0; i < s.count; i++) out.push([s.anchor(i), s.head(i)]);
  return out;
}

describe('SearchQuery', () => {
  it('matches literally and ignores case by default', () => {
    expect(matches('a.b A.B axb', { search: 'a.b' })).toEqual(['0-3', '4-7']);
    expect(matches('a.b A.B', { search: 'a.b', caseSensitive: true })).toEqual(['0-3']);
  });
  it('supports regular expressions, whole words and invalid patterns', () => {
    expect(matches('ab1 ab22', { search: 'ab\\d+', regexp: true })).toEqual(['0-3', '4-8']);
    expect(matches('cat concat cat_ cat', { search: 'cat', wholeWord: true })).toEqual(['0-3', '16-19']);
    expect(new SearchQuery({ search: '(', regexp: true }).valid).toBe(false);
    expect(new SearchQuery({ search: '' }).valid).toBe(false);
  });
  it('matches line by line and limits to the selection', () => {
    expect(matches('ab\nab', { search: 'b\na', regexp: true })).toEqual([]);
    expect(matches('xx xx xx', { search: 'xx', inSelection: [3, 8] })).toEqual(['3-5', '6-8']);
  });
  it('expands groups in regexp replacements', () => {
    expect(new SearchQuery({ search: '(\\w+)=(\\w+)', regexp: true, replace: '$2=$1' }).replacement('a=b')).toBe('b=a');
    expect(new SearchQuery({ search: 'a', replace: '$1' }).replacement('a')).toBe('$1');
  });
});

describe('search commands', () => {
  it('opens the panel seeded with the selection and closes it', () => {
    const t = target('foo bar foo', SelectionSet.range(0, 3));
    expect(openSearchPanel(t)).toBe(true);
    expect(searchPanelOpen(t.state)).toBe(true);
    expect(getSearchQuery(t.state).search).toBe('foo');
    expect(closeSearchPanel(t)).toBe(true);
    expect(searchPanelOpen(t.state)).toBe(false);
    expect(closeSearchPanel(t)).toBe(false);
  });
  it('finds next and previous with wrapping', () => {
    const t = target('x foo foo x', SelectionSet.cursor(0));
    setQuery(t, { search: 'foo' });
    findNext(t);
    expect(sel(t)).toEqual([[2, 5]]);
    findNext(t);
    expect(sel(t)).toEqual([[6, 9]]);
    findNext(t);
    expect(sel(t)).toEqual([[2, 5]]);
    findPrevious(t);
    expect(sel(t)).toEqual([[6, 9]]);
    findPrevious(t);
    expect(sel(t)).toEqual([[2, 5]]);
  });
  it('finds previous across lines', () => {
    const t = target('foo\nbar\nfoo bar', SelectionSet.cursor(8));
    setQuery(t, { search: 'foo' });
    findPrevious(t);
    expect(sel(t)).toEqual([[0, 3]]);
  });
  it('selects all matches', () => {
    const t = target('a b a b a');
    setQuery(t, { search: 'a' });
    expect(selectMatches(t)).toBe(true);
    expect(sel(t)).toEqual([[0, 1], [4, 5], [8, 9]]);
  });
  it('replaces the selected match and moves on, or finds one first', () => {
    const t = target('one two one', SelectionSet.cursor(0));
    setQuery(t, { search: 'one', replace: '1' });
    replaceNext(t);
    expect(sel(t)).toEqual([[0, 3]]);
    expect(t.state.sliceDoc()).toBe('one two one');
    replaceNext(t);
    expect(t.state.sliceDoc()).toBe('1 two one');
    expect(sel(t)).toEqual([[6, 9]]);
    replaceNext(t);
    expect(t.state.sliceDoc()).toBe('1 two 1');
  });
  it('replaces all in one transaction', () => {
    const t = target('a-b a-b');
    setQuery(t, { search: '(a)-(b)', regexp: true, replace: '$2+$1' });
    expect(replaceAll(t)).toBe(true);
    expect(t.state.sliceDoc()).toBe('b+a b+a');
  });
  it('toggles find in selection', () => {
    const t = target('xx xx xx', SelectionSet.range(3, 8));
    setQuery(t, { search: 'xx' });
    expect(toggleFindInSelection(t)).toBe(true);
    expect(getSearchQuery(t.state).inSelection).toEqual([3, 8]);
    t.dispatch(t.state.update({ selection: SelectionSet.cursor(0) }));
    findNext(t);
    expect(sel(t)).toEqual([[3, 5]]);
    expect(toggleFindInSelection(t)).toBe(true);
    expect(getSearchQuery(t.state).inSelection).toBe(null);
  });
  it('does nothing without a valid query or in read-only documents', () => {
    const t = target('abc');
    expect(findNext(t)).toBe(false);
    const ro = { state: EditorState.create({ doc: 'a', extensions: [search(), EditorState.readOnly.of(true)] }), dispatch() {} };
    ro.state = ro.state.update({ effects: setSearchQuery.of(new SearchQuery({ search: 'a' })) }).state;
    expect(replaceAll(ro)).toBe(false);
  });
});
