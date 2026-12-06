// glyphpad/fold (plan §8.9, §9.3): code folding on the core's `hiddenLines` facet. A fold hides
// whole lines: from the line after its header to the line holding its end. Foldable ranges come
// from the `foldService` facet (a language can provide one), falling back to indentation.
import {
  cellColumnAt,
  type CommandInfo,
  commands,
  type CommandTarget,
  type EditorState,
  type EditorView,
  type Extension,
  Facet,
  gutter,
  hiddenLines,
  parseColor,
  renderLayer,
  type StateCommand,
  StateEffect,
  StateEffectType,
  StateField,
  type TextBuffer,
  type Transaction,
} from './index.js';

/** A foldable range by document offsets: `from` at the end of the header line, `to` at the end of the last folded line. */
export interface FoldRange {
  readonly from: number;
  readonly to: number;
}

/** Foldable range starting at `line`, or null. The first service that answers wins. */
export type FoldSource = (state: EditorState, line: number) => FoldRange | null;

export const foldService = Facet.define<FoldSource>({ name: 'foldService' });

/** Indent of `line` in columns, or -1 for a blank line. */
function indentOf(doc: TextBuffer, line: number, tab: number): number {
  const to = doc.lineEnd(line);
  let col = 0;
  for (let p = doc.lineStart(line); p < to; p++) {
    const c = doc.charCodeAt(p);
    if (c === 32) col++;
    else if (c === 9) col += tab - (col % tab);
    else return col;
  }
  return -1;
}

/** @cold Indentation-based folding: the lines after `line` indented deeper than it (blank lines inside count). */
export function foldIndent(state: EditorState, line: number): FoldRange | null {
  const doc = state.doc;
  const tab = state.tabSize;
  const own = indentOf(doc, line, tab);
  if (own < 0) return null;
  let last = -1;
  for (let l = line + 1; l < doc.lineCount; l++) {
    const ind = indentOf(doc, l, tab);
    if (ind < 0) continue;
    if (ind <= own) break;
    last = l;
  }
  return last < 0 ? null : { from: doc.lineEnd(line), to: doc.lineEnd(last) };
}

/** Foldable range at `line` from the services, then indentation. */
export function foldable(state: EditorState, line: number): FoldRange | null {
  for (const f of state.facet(foldService)) {
    const r = f(state, line);
    if (r) return r;
  }
  return foldIndent(state, line);
}

export const foldEffect: StateEffectType<FoldRange> = StateEffectType.define<FoldRange>({ name: 'fold', map: mapRange });
export const unfoldEffect: StateEffectType<FoldRange> = StateEffectType.define<FoldRange>({ name: 'unfold', map: mapRange });

function mapRange(r: FoldRange, changes: Transaction['changes']): FoldRange | undefined {
  const from = changes.mapPos(r.from, 1);
  const to = changes.mapPos(r.to, -1);
  return from < to ? { from, to } : undefined;
}

/** Folded ranges, sorted by `from`, plus the hidden line ranges they give. */
interface Folds {
  readonly ranges: readonly FoldRange[];
  readonly lines: readonly number[];
}

const NO_FOLDS: Folds = { ranges: [], lines: [] };

function linesOf(doc: TextBuffer, ranges: readonly FoldRange[]): number[] {
  const out: number[] = [];
  for (const r of ranges) {
    const a = doc.lineNumberAt(r.from) + 1;
    const b = doc.lineNumberAt(r.to);
    if (b >= a) out.push(a, b);
  }
  return out;
}

/** Whether a selection head sits in the lines a fold hides (it then unfolds). */
function headInside(state: EditorState, r: FoldRange): boolean {
  const sel = state.selection;
  for (let i = 0; i < sel.count; i++) {
    const h = sel.head(i);
    if (h > r.from && h <= r.to) return true;
  }
  return false;
}

export const foldState: StateField<Folds> = StateField.define<Folds>({
  name: 'folds',
  create: () => NO_FOLDS,
  update(value, tr) {
    let ranges = value.ranges;
    let changed = false;
    if (tr.docChanged && ranges.length > 0) {
      const next: FoldRange[] = [];
      for (const r of ranges) {
        const m = mapRange(r, tr.changes);
        if (m) next.push(m);
      }
      ranges = next;
      changed = true;
    }
    for (const e of tr.effects) {
      if (e.is(foldEffect)) {
        if (ranges.some((r) => r.from === e.value.from && r.to === e.value.to)) continue;
        ranges = [...ranges, e.value].sort((a, b) => a.from - b.from);
        changed = true;
      } else if (e.is(unfoldEffect)) {
        const v = e.value;
        const next = ranges.filter((r) => r.to < v.from || r.from > v.to);
        if (next.length !== ranges.length) {
          ranges = next;
          changed = true;
        }
      }
    }
    if (ranges.length > 0 && (tr.selectionSet || tr.docChanged)) {
      const state = tr.state;
      const next = ranges.filter((r) => !headInside(state, r));
      if (next.length !== ranges.length) {
        ranges = next;
        changed = true;
      }
    }
    if (!changed) return value;
    return ranges.length === 0 ? NO_FOLDS : { ranges, lines: linesOf(tr.newDoc, ranges) };
  },
});

/** Folded ranges of a state (empty without `folding()`). */
export function foldedRanges(state: EditorState): readonly FoldRange[] {
  return state.field(foldState, false)?.ranges ?? NO_FOLDS.ranges;
}

/** The fold whose header is `line`, if folded. */
export function foldAt(state: EditorState, line: number): FoldRange | null {
  const doc = state.doc;
  for (const r of foldedRanges(state)) if (doc.lineNumberAt(r.from) === line) return r;
  return null;
}

function dispatchEffects(target: CommandTarget, effects: StateEffect<FoldRange>[], selection?: number): boolean {
  if (effects.length === 0) return false;
  const st = target.state;
  const withField = st.field(foldState, false) ? [] : [StateEffect.appendConfig.of(foldState)];
  target.dispatch(
    st.update({
      effects: [...withField, ...(effects as unknown as StateEffect<Extension>[])],
      ...(selection !== undefined ? { selection: { anchor: selection } } : {}),
      userEvent: 'fold',
    }),
  );
  return true;
}

/** The innermost foldable range around `line`: its own, or that of the nearest header above that covers it. */
function foldableAround(state: EditorState, line: number): FoldRange | null {
  const doc = state.doc;
  for (let l = line; l >= 0 && l >= line - 2000; l--) {
    const r = foldable(state, l);
    if (r && (l === line || doc.lineNumberAt(r.to) >= line)) return r;
  }
  return null;
}

/** Folds the innermost foldable block at each cursor; a cursor inside moves to the header's end. */
export const foldCode: StateCommand = (target) => {
  const state = target.state;
  const sel = state.selection;
  const effects: StateEffect<FoldRange>[] = [];
  let move: number | undefined;
  for (let i = 0; i < sel.count; i++) {
    const line = state.doc.lineNumberAt(sel.head(i));
    const r = foldableAround(state, line);
    if (!r || foldedRanges(state).some((f) => f.from === r.from)) continue;
    effects.push(foldEffect.of(r));
    if (sel.head(i) > r.from && sel.head(i) <= r.to) move = r.from;
  }
  return dispatchEffects(target, effects, move);
};

/** Unfolds the folds at the cursors' lines. */
export const unfoldCode: StateCommand = (target) => {
  const state = target.state;
  const sel = state.selection;
  const effects: StateEffect<FoldRange>[] = [];
  for (let i = 0; i < sel.count; i++) {
    const f = foldAt(state, state.doc.lineNumberAt(sel.head(i)));
    if (f) effects.push(unfoldEffect.of(f));
  }
  return dispatchEffects(target, effects);
};

/** Folds or unfolds the block at the main cursor. */
export const toggleFold: StateCommand = (target) => {
  const state = target.state;
  const line = state.doc.lineNumberAt(state.selection.head(state.selection.main));
  return foldAt(state, line) ? unfoldCode(target) : foldCode(target);
};

/** Folds every top-level foldable block (or, with `level`, blocks at that nesting depth, 1-based). */
export function foldLevel(level: number): StateCommand {
  return (target) => {
    const state = target.state;
    const doc = state.doc;
    const effects: StateEffect<FoldRange>[] = [];
    const ends: number[] = [];
    let move: number | undefined;
    const head = state.selection.head(state.selection.main);
    for (let l = 0; l < doc.lineCount; l++) {
      while (ends.length > 0 && ends[ends.length - 1]! < l) ends.pop();
      const r = foldable(state, l);
      if (!r) continue;
      const end = doc.lineNumberAt(r.to);
      if (ends.length + 1 === level) {
        effects.push(foldEffect.of(r));
        if (head > r.from && head <= r.to) move = r.from;
      }
      ends.push(end);
    }
    return dispatchEffects(target, effects, move);
  };
}

export const foldAll: StateCommand = foldLevel(1);

/** Unfolds everything. */
export const unfoldAll: StateCommand = (target) => {
  const ranges = foldedRanges(target.state);
  return dispatchEffects(
    target,
    ranges.map((r) => unfoldEffect.of(r)),
  );
};

export const foldCommands: readonly CommandInfo[] = [
  { id: 'fold.fold', title: 'Fold', category: 'view', run: foldCode },
  { id: 'fold.unfold', title: 'Unfold', category: 'view', run: unfoldCode },
  { id: 'fold.toggle', title: 'Toggle Fold', category: 'view', run: toggleFold },
  { id: 'fold.foldAll', title: 'Fold All', category: 'view', run: foldAll },
  { id: 'fold.unfoldAll', title: 'Unfold All', category: 'view', run: unfoldAll },
  { id: 'fold.foldLevel2', title: 'Fold Level 2', category: 'view', run: foldLevel(2) },
  { id: 'fold.foldLevel3', title: 'Fold Level 3', category: 'view', run: foldLevel(3) },
];

const OPEN = 0x2304; // ⌄
const CLOSED = 0x203a; // ›

export interface FoldGutterConfig {
  /** CSS hex color of the markers; defaults to the theme's `gutter`. */
  readonly color?: string;
}

/** @cold A gutter with a marker on foldable lines; clicking it folds or unfolds. */
export function foldGutter(config: FoldGutterConfig = {}): Extension {
  return gutter({
    id: 'fold',
    // One blank cell before the marker keeps it off the line numbers.
    width: 2,
    align: 'right',
    color: config.color,
    lineDependent: false,
    lineText(view, line, out) {
      const state = view.state;
      if (foldAt(state, line)) {
        out[0] = CLOSED;
        return 1;
      }
      if (!foldable(state, line)) return 0;
      out[0] = OPEN;
      return 1;
    },
    changed: (state, prev) => state.field(foldState, false) !== prev.field(foldState, false) || state.doc !== prev.doc,
    pointerdown(view, line) {
      const state = view.state;
      const f = foldAt(state, line);
      if (f) return dispatchEffects(view, [unfoldEffect.of(f)]);
      const r = foldable(state, line);
      if (!r) return false;
      const head = state.selection.head(state.selection.main);
      return dispatchEffects(view, [foldEffect.of(r)], head > r.from && head <= r.to ? r.from : undefined);
    },
  });
}

export interface FoldingConfig {
  /** CSS hex color of the placeholder box after a folded header. */
  readonly placeholderColor?: string;
}

/** @cold Folding: the fold state, the `hiddenLines` it provides, a placeholder mark, and `fold.*` commands. */
export function folding(config: FoldingConfig = {}): Extension {
  const color = parseColor(config.placeholderColor ?? '#8080804d');
  return [
    foldState,
    hiddenLines.from(foldState, (f) => f.lines),
    commands.of(foldCommands),
    renderLayer.of({
      under: true,
      build(view: EditorView, sink, first, last) {
        const ranges = foldedRanges(view.state);
        if (ranges.length === 0) return;
        const doc = view.state.doc;
        const m = view.metrics;
        const pad = Math.max(1, Math.round(m.dpr)) | 0;
        for (const r of ranges) {
          const line = doc.lineNumberAt(r.from);
          if (line < first || line > last) continue;
          const col = cellColumnAt(doc, doc.lineStart(line), r.from, view.state.tabSize);
          sink.box(line, col + 1, 0, pad, (m.cellW * 3) | 0, (m.lineH - 2 * pad) | 0, color);
        }
      },
    }),
  ];
}
