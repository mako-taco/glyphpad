// glyphpad/brackets (plan §8.9): bracket matching and auto-closing brackets, on the public API only.
// Matching asks the language first (`bracketMatcher`, from the syntax tree with glyphpad/lang-lezer),
// which skips brackets in strings and comments; without one it is a textual scan.
import {
  charClass,
  CLASS_WORD,
  bracketMatcher,
  type CommandTarget,
  EditorState,
  type EditorView,
  type Extension,
  commands,
  inputHandler,
  inputHooks,
  type LayerSink,
  parseColor,
  renderLayer,
  SelectionBuilder,
  type StateCommand,
  type TextBuffer,
  ViewPlugin,
  type ViewUpdate,
} from './index.js';

/** Cursors whose brackets are matched; more are ignored (VS Code matches every cursor). */
const MAX_CURSORS = 64;

export interface BracketMatchingConfig {
  /** Bracket pairs as consecutive characters. Default `()[]{}`. */
  readonly brackets?: string;
  /** Characters scanned for the partner before giving up. Default 10,000. */
  readonly maxScan?: number;
  /** CSS hex background of a matched pair. */
  readonly color?: string;
  /** CSS hex background of a bracket without a partner. */
  readonly unmatchedColor?: string;
}

/** @cold Codes of the opening and closing brackets in `pairs`. */
function bracketCodes(pairs: string): Int32Array {
  const codes = new Int32Array(pairs.length);
  for (let i = 0; i < pairs.length; i++) codes[i] = pairs.charCodeAt(i);
  return codes;
}

/** @hot Index of `code` in `codes`, or -1. Even indexes open, odd ones close. */
function bracketIndex(codes: Int32Array, code: number): number {
  for (let i = 0; i < codes.length; i++) if (codes[i] === code) return i;
  return -1;
}

/**
 * @hot The partner of the bracket at `pos` (whose index in `codes` is `k`), or -1 within `maxScan`
 * characters. Nested pairs of the same kind are skipped.
 */
export function matchBracketAt(doc: TextBuffer, pos: number, codes: Int32Array, k: number, maxScan: number): number {
  const same = codes[k]!;
  const other = codes[k ^ 1]!;
  const dir = (k & 1) === 0 ? 1 : -1;
  const end = dir > 0 ? Math.min(doc.length, pos + maxScan) : Math.max(-1, pos - maxScan);
  let depth = 0;
  for (let p = pos + dir; p !== end; p += dir) {
    const c = doc.charCodeAt(p);
    if (c === same) depth++;
    else if (c === other) {
      if (depth === 0) return p;
      depth--;
    }
  }
  return -1;
}

class MatchState {
  /** Pairs as (bracket, partner or -1), at most one pair per cursor. */
  readonly pos = new Int32Array(MAX_CURSORS * 2);
  count = 0;

  constructor(
    readonly view: EditorView,
    readonly codes: Int32Array,
    readonly maxScan: number,
  ) {
    this.compute(view.state);
  }

  update(u: ViewUpdate): void {
    if (u.docChanged || u.selectionSet || u.configChanged) this.compute(u.state);
  }

  /** @hot The bracket after each cursor, else the one before it, as VS Code picks. */
  compute(state: EditorState): void {
    const sel = state.selection;
    const doc = state.doc;
    const codes = this.codes;
    const matchers = state.facet(bracketMatcher);
    let n = 0;
    const count = Math.min(sel.count, MAX_CURSORS);
    for (let i = 0; i < count; i++) {
      if (!sel.isEmpty(i)) continue;
      const head = sel.head(i);
      let at = head;
      let k = head < doc.length ? bracketIndex(codes, doc.charCodeAt(head)) : -1;
      if (k < 0 && head > 0) {
        at = head - 1;
        k = bracketIndex(codes, doc.charCodeAt(at));
      }
      if (k < 0) continue;
      const syntax = matchers.length > 0 ? matchers[0]!(state, at) : null;
      if (syntax === -2) continue;
      this.pos[n * 2] = at;
      this.pos[n * 2 + 1] = syntax !== null ? syntax : matchBracketAt(doc, at, codes, k, this.maxScan);
      n++;
    }
    this.count = n;
  }
}

/** @cold Highlights the bracket next to each cursor and its partner. */
export function bracketMatching(config: BracketMatchingConfig = {}): Extension {
  const codes = bracketCodes(config.brackets ?? '()[]{}');
  const maxScan = config.maxScan ?? 10_000;
  const color = parseColor(config.color ?? '#80808040');
  const unmatched = parseColor(config.unmatchedColor ?? '#ff303050');
  const plugin = ViewPlugin.define((view) => new MatchState(view, codes, maxScan));
  return [
    plugin,
    renderLayer.of({
      under: true,
      /** @hot */
      build(view: EditorView, sink: LayerSink, first: number, last: number): void {
        const m = view.plugin(plugin);
        if (m === null) return;
        const doc = view.state.doc;
        for (let i = 0; i < m.count; i++) {
          const a = m.pos[i * 2]!;
          const b = m.pos[i * 2 + 1]!;
          const c = b < 0 ? unmatched : color;
          drawAt(sink, doc, a, c, first, last);
          if (b >= 0) drawAt(sink, doc, b, c, first, last);
        }
      },
    }),
  ];
}

/** @hot One character's cell, when its line is visible. */
function drawAt(sink: LayerSink, doc: TextBuffer, pos: number, color: number, first: number, last: number): void {
  const line = doc.lineNumberAt(pos);
  if (line >= first && line <= last) sink.range(pos, pos + 1, color);
}

export interface CloseBracketsConfig {
  /** Pairs that are closed automatically, as consecutive characters. Default `()[]{}''""\`\``. */
  readonly brackets?: string;
  /** An opening bracket is closed only before one of these characters, whitespace or the line end. Default `)]}:;>,`. */
  readonly before?: string;
}

const DEFAULT_CLOSE = '()[]{}\'\'""``';

/** @cold Inserts the closing bracket with the opening one, types over it, and wraps selections. */
export function closeBrackets(config: CloseBracketsConfig = {}): Extension {
  const pairs = config.brackets ?? DEFAULT_CLOSE;
  const before = config.before ?? ')]}:;>,';
  const del = deleteBracketPairFor(pairs);
  return [
    inputHandler.of((view, _from, _to, text) => handleClose(view, text, pairs, before)),
    inputHooks.of({
      beforeinput: (_event, intent, view) => intent === 'deleteContentBackward' && del(view),
    }),
    commands.of([{ id: 'brackets.deleteBracketPair', title: 'Delete Bracket Pair', category: 'edit', run: del }]),
  ];
}

/** @cold Typed text: true when it opened, closed or wrapped with a pair (one transaction, one undo step). */
function handleClose(view: EditorView, text: string, pairs: string, before: string): boolean {
  if (text.length !== 1 || view.state.readOnly) return false;
  const k = pairs.indexOf(text);
  if (k < 0) return false;
  const state = view.state;
  const doc = state.doc;
  const sel = state.selection;
  const isOpen = (k & 1) === 0;
  const close = pairs[k | 1]!;
  const symmetric = close === text;
  // Type over: every cursor sits right before this closing character.
  if (!isOpen || symmetric) {
    let over = true;
    for (let i = 0; i < sel.count && over; i++) over = sel.isEmpty(i) && doc.charCodeAt(sel.head(i)) === text.charCodeAt(0);
    if (over) {
      const out = new SelectionBuilder();
      for (let i = 0; i < sel.count; i++) out.add(sel.head(i) + 1);
      view.dispatch({ selection: out.finish(sel.main), userEvent: 'input.type', scrollIntoView: true });
      return true;
    }
    if (!isOpen) return false;
  }
  const wordChars = state.facet(EditorState.wordChars);
  const changes: { from: number; to: number; insert: string }[] = [];
  const out = new SelectionBuilder();
  let delta = 0;
  for (let i = 0; i < sel.count; i++) {
    const from = sel.from(i);
    const to = sel.to(i);
    if (from !== to) {
      // Wrap the selection, keeping it selected inside the brackets.
      changes.push({ from, to: from, insert: text }, { from: to, to, insert: close });
      const forward = sel.head(i) >= sel.anchor(i);
      out.add((forward ? from : to) + delta + 1, (forward ? to : from) + delta + 1);
      delta += 2;
      continue;
    }
    const next = from < doc.length ? doc.charCodeAt(from) : -1;
    const okNext = next < 0 || next === 10 || next === 32 || next === 9 || before.indexOf(String.fromCharCode(next)) >= 0;
    // A quote right after a word character is an apostrophe, not an opening quote.
    const prev = from > 0 ? doc.charCodeAt(from - 1) : -1;
    const okPrev = !symmetric || prev < 0 || charClass(prev, wordChars) !== CLASS_WORD;
    const insert = okNext && okPrev ? text + close : text;
    changes.push({ from, to, insert });
    out.add(from + delta + 1);
    delta += insert.length;
  }
  view.dispatch({ changes, selection: out.finish(sel.main), userEvent: 'input.type', scrollIntoView: true });
  return true;
}

/**
 * @cold Backspace between an empty pair (`(|)`) deletes both characters, at every cursor; false
 * (so the default Backspace runs) unless every cursor sits inside a pair.
 */
export function deleteBracketPairFor(pairs: string = DEFAULT_CLOSE): StateCommand {
  return (target: CommandTarget): boolean => {
    const state = target.state;
    if (state.readOnly) return false;
    const doc = state.doc;
    const sel = state.selection;
    for (let i = 0; i < sel.count; i++) {
      const h = sel.head(i);
      if (!sel.isEmpty(i) || h === 0 || h >= doc.length) return false;
      const k = pairs.indexOf(String.fromCharCode(doc.charCodeAt(h - 1)));
      if (k < 0 || (k & 1) !== 0 || pairs.charCodeAt(k + 1) !== doc.charCodeAt(h)) return false;
    }
    const changes: { from: number; to: number }[] = [];
    const out = new SelectionBuilder();
    for (let i = 0; i < sel.count; i++) {
      const h = sel.head(i);
      changes.push({ from: h - 1, to: h + 1 });
      out.add(h - 1 - 2 * i);
    }
    target.dispatch(state.update({ changes, selection: out.finish(sel.main), userEvent: 'delete.backward', scrollIntoView: true }));
    return true;
  };
}

/** Deletes an empty bracket pair around each cursor (default pairs). */
export const deleteBracketPair: StateCommand = deleteBracketPairFor();
