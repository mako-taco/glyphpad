import { RangeSet, RangeSetBuilder } from '../soa/range-set.js';
import { type StyleSpec, StyleTable } from '../soa/intern.js';
import { type Extension, Facet } from '../state/extension.js';
import type { SelectionSet } from '../state/selection.js';
import type { EditorState, Transaction } from '../state/transaction.js';
import type { EditorView } from './editor-view.js';

// Extension points of the view (plan §8.2–§8.7): view plugins, decorations, gutters, render layers,
// DOM and input handlers, and the exception sink every plugin error goes to.

/** What a view plugin's `create` returns. */
export interface PluginValue {
  /** Once per frame, in frame stage 2, with everything since the previous frame (§8.2). */
  update?(update: ViewUpdate): void;
  destroy?(): void;
}

/**
 * @pluginSurface One reused instance per view, refilled before plugins run (MEM-3). `transactions`
 * holds every transaction since the previous update, oldest first; borrowed for the call.
 */
export class ViewUpdate {
  /** @internal */
  constructor(readonly view: EditorView) {
    this.state = view.state;
    this.startState = view.state;
  }
  state: EditorState;
  startState: EditorState;
  readonly transactions: Transaction[] = [];
  docChanged = false;
  selectionSet = false;
  /** The visible line range changed (scrolling, resizing, edits above it). */
  viewportChanged = false;
  focusChanged = false;
  /** Size, DPR or font metrics changed. */
  geometryChanged = false;
  /** The configuration changed. */
  configChanged = false;
}

export type DomEventHandler<This = unknown> = (this: This, event: Event, view: EditorView) => boolean | void;
/** Handlers by DOM event type. Returning true calls `preventDefault` and stops the core's handling. */
export type DomEventHandlers<This = unknown> = { readonly [type: string]: DomEventHandler<This> };

export interface PluginSpec<V extends PluginValue> {
  /** Decorations from view-dependent plugin state (§8.4). */
  decorations?: (value: V) => RangeSet;
  /** DOM event handlers, called with the plugin value as `this`. */
  eventHandlers?: DomEventHandlers<V>;
  /** Extensions the plugin brings along (facets it provides, commands, …). */
  provide?: (plugin: ViewPlugin<V>) => Extension;
}

/** A plugin with an instance per view (§8.2). Use the plugin itself as an extension. */
export class ViewPlugin<V extends PluginValue = PluginValue> {
  readonly extension: Extension;

  private constructor(
    /** @internal */ readonly create: (view: EditorView) => V,
    /** @internal */ readonly spec: PluginSpec<V>,
  ) {
    this.extension = [viewPlugin.of(this as unknown as ViewPlugin), spec.provide?.(this) ?? []];
  }

  static define<V extends PluginValue>(create: (view: EditorView) => V, spec: PluginSpec<V> = {}): ViewPlugin<V> {
    return new ViewPlugin(create, spec);
  }
}

/** @internal */
export const viewPlugin = Facet.define<ViewPlugin>({ name: 'viewPlugin' });

/**
 * Where plugin, listener, handler and render-pass errors go (§8.2). The first sink wins; the default
 * is `console.error`. `context` names the source, for example `plugin`, `updateListener` or `pass:id`.
 */
export const exceptionSink = Facet.define<(error: unknown, context: string) => void>({ name: 'exceptionSink' });

/** @cold Reports an error to the state's exception sink. */
export function logException(state: EditorState, error: unknown, context: string): void {
  const sinks = state.facet(exceptionSink);
  if (sinks.length > 0) sinks[0]!(error, context);
  else console.error(`glyphpad: ${context}:`, error);
}

/** Runs after each transaction on the event clock, without layout (§8.7). */
export const updateListener = Facet.define<(update: ViewUpdate) => void>({ name: 'updateListener' });

/** @internal */
export const domEventHandlers = Facet.define<DomEventHandlers>({ name: 'domEventHandlers' });

/** Intercepts typed text at the main selection (auto-close brackets, auto-indent triggers). True means handled. */
export const inputHandler = Facet.define<(view: EditorView, from: number, to: number, text: string) => boolean>({ name: 'inputHandler' });

/** A drag-selection gesture that replaces the core's (§9.2). */
export interface MouseSelectionStyle {
  /** The selection for the pointer's current position; `extend` is Shift, `multiple` the multi-cursor modifier. */
  get(event: PointerEvent, extend: boolean, multiple: boolean): SelectionSet;
  /** Called with view updates during the gesture; return true when the selection must be recomputed. */
  update?(update: ViewUpdate): boolean | void;
}

/** Replaces or augments the primary-button drag selection (§8.7). The first non-null style wins. */
export const mouseSelectionStyle = Facet.define<(view: EditorView, event: PointerEvent) => MouseSelectionStyle | null>({
  name: 'mouseSelectionStyle',
});

/**
 * Mark and line decorations (§8.4): range sets whose values are style ids from `styles`. Sets from
 * higher-precedence extensions draw over lower ones.
 */
export const decorations = Facet.define<RangeSet | ((view: EditorView) => RangeSet)>({ name: 'decorations' });

/** A gutter column (§8.5). Gutters stack left to right in precedence order; `lineText` writes into a borrowed scratch. */
export interface GutterSpec {
  readonly id: string;
  /** Width in cells; a function is re-read when the configuration or the line count changes. */
  readonly width: number | ((view: EditorView) => number);
  /** Writes the line's marker text as code points into `out` and returns their count. */
  lineText(view: EditorView, line: number, out: Uint32Array): number;
  readonly align?: 'left' | 'right';
  /** CSS hex color of the text; defaults to the theme's `gutter`. */
  readonly color?: string;
  /** The text depends on the line number, so it changes when lines are inserted or removed. Default true. */
  readonly lineDependent?: boolean;
  /** True when the gutter's text differs between the states (a breakpoint toggled): visible rows are rebuilt. */
  changed?(state: EditorState, prev: EditorState): boolean;
  /** Pointer down on the gutter at `line`. Returning true stops the core's line selection. */
  pointerdown?(view: EditorView, line: number, event: PointerEvent): boolean;
}

export const gutters = Facet.define<GutterSpec>({ name: 'gutters' });

/** @cold A gutter (§8.5). */
export function gutter(spec: GutterSpec): Extension {
  return gutters.of(spec);
}

/** @pluginSurface Writes rectangles into a render layer; reused per view (MEM-3). Colors are packed 0xRRGGBBAA. */
export interface LayerSink {
  /** Cells `[c0, c1)` of `line` (columns as laid out), `h` > 0 for a strip of that height at the bottom. */
  cells(line: number, c0: number, c1: number, color: number, h?: number): void;
  /** A rectangle over `[from, to)` of one line, by document offsets. */
  range(from: number, to: number, color: number): void;
  /** A rectangle in device px. */
  rect(x: number, y: number, w: number, h: number, color: number): void;
  /**
   * A `w` × `h` rectangle (device px, integers) at offset (`x`, `y`) from the top-left corner of cell
   * `col` of `line`; for guides, whitespace marks and other cell-sized glyphs. Skipped off screen.
   */
  box(line: number, col: number, x: number, y: number, w: number, h: number, color: number): void;
}

/**
 * @pluginSurface Rectangles a plugin draws with the core's rectangle pass (§8.2 `renderLayer`):
 * `under` the text (backgrounds, guides) or over it. `build` runs whenever the view rebuilds its
 * rectangles (scrolling, edits, selection changes, `view.requestLayers()`), for the visible lines.
 */
export interface RenderLayer {
  readonly under?: boolean;
  build(view: EditorView, sink: LayerSink, firstLine: number, lastLine: number): void;
}

export const renderLayer = Facet.define<RenderLayer>({ name: 'renderLayer' });

/**
 * Lines the view skips (§9.3, folding). Each value is a flat list of inclusive line ranges,
 * `[from0, to0, from1, to1, …]`; ranges may overlap and come in any order.
 */
export const hiddenLines = Facet.define<readonly number[]>({ name: 'hiddenLines' });

/** The style table decoration values index (§3.2): one per page, so ids are valid in every view. */
export const styles = new StyleTable();

/** Object helpers over `styles` and `RangeSetBuilder` (§8.4). Widget, replace and block decorations come in M8. */
export const Decoration = {
  /** @cold Style id of a mark decoration. */
  mark(style: StyleSpec): number {
    return styles.intern(style);
  },
  /** @cold Style id of a line decoration: its background covers every line the range touches. */
  line(style: StyleSpec): number {
    return styles.intern({ ...style, wholeLine: true });
  },
  /** @cold A set from ranges in any order. */
  set(ranges: readonly { readonly from: number; readonly to: number; readonly value: number }[]): RangeSet {
    const sorted = ranges.slice().sort((a, b) => a.from - b.from || a.to - b.to);
    const b = new RangeSetBuilder();
    for (const r of sorted) b.add(r.from, r.to, r.value);
    return b.finish();
  },
  none: RangeSet.empty,
};
