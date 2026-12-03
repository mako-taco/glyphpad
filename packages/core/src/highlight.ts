// glyphpad/highlight (plan §16): the highlighter interface, scope interning, syntax themes, and the
// token window every highlighter adapter (Lezer, TextMate, third-party) writes into.
//
// Tokens flow as numbers: an adapter writes (from, to, scopeId) into a TokenSink; the sink resolves
// the scope to a style id of the page's StyleTable through the active theme (one Int32Array lookup)
// and appends it to a RangeSet that the view reads as a decoration set. Scope names are interned
// once at cold time, so a token costs no string work.

import {
  type ChangeSet,
  type EditorState,
  type EditorView,
  type Extension,
  Facet,
  Interner,
  type PluginValue,
  RangeSet,
  RangeSetBuilder,
  type StyleSpec,
  styles,
  ViewPlugin,
  type ViewUpdate,
} from './index.js';

/** Page-wide scope ids: a scope name such as `keyword.control` maps to one dense integer (§3.2). */
export const scopes = new Interner();

/** @cold Id of a scope name (dotted, broad to specific: `string.regexp`). */
export function scope(name: string): number {
  return scopes.intern(name);
}

/** @pluginSurface Where adapters write tokens, in document order. Reused per view (MEM-3). */
export interface TokenSink {
  /** A token over `[from, to)` with an interned scope id from `scope()`. */
  add(from: number, to: number, scopeId: number): void;
}

/**
 * A syntax theme: scope names to styles. A token's scope resolves to the longest dotted prefix the
 * theme has, so `keyword.control.js` falls back to `keyword.control`, then `keyword`. A scope with
 * several space-separated names (nested or inherited tags) takes the last name that resolves.
 * Only the four font styles of §6.1 exist; there is no per-token family or size.
 */
export type SyntaxTheme = { readonly [scope: string]: StyleSpec };

/** The active syntax theme. Several are merged; higher precedence wins per scope. */
export const syntaxTheme = Facet.define<SyntaxTheme, SyntaxTheme>({
  name: 'syntaxTheme',
  combine(themes) {
    if (themes.length === 1) return themes[0]!;
    const out: { [scope: string]: StyleSpec } = {};
    for (let i = themes.length - 1; i >= 0; i--) Object.assign(out, themes[i]);
    return out;
  },
});

const UNRESOLVED = -1;

/** Scope ids to style ids for one theme, resolved lazily and cached in a typed array. */
export class ScopeStyles {
  private _cache = new Int32Array(64).fill(UNRESOLVED);

  private constructor(readonly theme: SyntaxTheme) {}

  private static readonly _byTheme = new WeakMap<SyntaxTheme, ScopeStyles>();

  /** @cold The resolver for a theme (one per theme object). */
  static of(theme: SyntaxTheme): ScopeStyles {
    let r = ScopeStyles._byTheme.get(theme);
    if (r === undefined) {
      r = new ScopeStyles(theme);
      ScopeStyles._byTheme.set(theme, r);
    }
    return r;
  }

  /** @hot Style id of a scope id (0: unstyled). */
  style(scopeId: number): number {
    const c = this._cache;
    if (scopeId < c.length) {
      const v = c[scopeId]!;
      if (v !== UNRESOLVED) return v;
    }
    return this._resolve(scopeId);
  }

  /** @cold */
  private _resolve(scopeId: number): number {
    if (scopeId >= this._cache.length) {
      const next = new Int32Array(Math.max(scopeId + 1, this._cache.length * 2)).fill(UNRESOLVED);
      next.set(this._cache);
      this._cache = next;
    }
    const name = scopes.name(scopeId) ?? '';
    const names = name.split(' ');
    let id = 0;
    for (let i = names.length - 1; i >= 0 && id === 0; i--) {
      let n = names[i]!;
      for (;;) {
        const spec = this.theme[n];
        if (spec !== undefined) {
          id = styles.intern(spec);
          break;
        }
        const dot = n.lastIndexOf('.');
        if (dot < 0) break;
        n = n.slice(0, dot);
      }
    }
    this._cache[scopeId] = id;
    return id;
  }
}

/** Lines above and below the visible ones that a token window also covers, so short scrolls rebuild nothing. */
export const WINDOW_MARGIN = 100;

/**
 * A token window: style-id tokens over a line range around the viewport, as a RangeSet the view
 * draws as decorations. Edits map it (so colors don't flash while a reparse is in flight, §16), and
 * it is rebuilt when the highlighter has new tokens or the viewport leaves it.
 */
export class TokenWindow implements TokenSink {
  /** The tokens, valid for `[from, to)` of the current document. */
  set: RangeSet = RangeSet.empty;
  from = 0;
  to = 0;
  /** The window was mapped through edits since the last build, so it may be stale. */
  stale = false;
  private readonly _builder = new RangeSetBuilder();
  private _styles: ScopeStyles;
  private _theme: SyntaxTheme;
  // The pending token, merged with abutting tokens of the same style.
  private _pFrom = -1;
  private _pTo = -1;
  private _pStyle = 0;

  constructor(state: EditorState) {
    this._theme = state.facet(syntaxTheme);
    this._styles = ScopeStyles.of(this._theme);
  }

  /** @hot Maps the tokens through a change, keeping them until a rebuild. */
  map(changes: ChangeSet): void {
    if (changes.empty) return;
    // mem-allow: an edit rewrites only the touched chunks (§3.2), within the per-keystroke budget (§3.4)
    this.set = this.set.map(changes);
    this.from = changes.mapPos(this.from, 1);
    this.to = changes.mapPos(this.to, -1);
    this.stale = true;
  }

  /** @cold The theme may have changed: true when it did (the window must be rebuilt). */
  themeChanged(state: EditorState): boolean {
    const t = state.facet(syntaxTheme);
    if (t === this._theme) return false;
    this._theme = t;
    this._styles = ScopeStyles.of(t);
    return true;
  }

  /** @hot The document range a rebuild should cover for the view's visible lines. */
  static range(view: EditorView, out: Float64Array): void {
    const doc = view.state.doc;
    const vis = view.visibleLines;
    const a = Math.max(0, vis.from - WINDOW_MARGIN);
    const b = Math.min(doc.lineCount - 1, vis.to + WINDOW_MARGIN);
    out[0] = doc.lineStart(a);
    out[1] = doc.lineEnd(b);
  }

  /** @hot True when the visible lines are no longer inside the window. */
  needs(view: EditorView): boolean {
    const doc = view.state.doc;
    const vis = view.visibleLines;
    const from = doc.lineStart(vis.from);
    const to = doc.lineEnd(Math.min(doc.lineCount - 1, vis.to));
    return from < this.from || to > this.to;
  }

  /** Starts a rebuild over `[from, to)`; write tokens with `add`, then call `finish`. */
  begin(from: number, to: number): void {
    this.from = from;
    this.to = to;
    this._pFrom = -1;
  }

  /** @hot */
  add(from: number, to: number, scopeId: number): void {
    if (to <= this.from || from >= this.to || to <= from) return;
    const style = this._styles.style(scopeId);
    if (style === 0) return;
    if (from < this.from) from = this.from;
    if (to > this.to) to = this.to;
    if (this._pFrom >= 0) {
      if (style === this._pStyle && from <= this._pTo) {
        if (to > this._pTo) this._pTo = to;
        return;
      }
      this._builder.add(this._pFrom, this._pTo, this._pStyle);
    }
    this._pFrom = from;
    this._pTo = to;
    this._pStyle = style;
  }

  /** Completes a rebuild: the new token set replaces the old one. */
  finish(): void {
    if (this._pFrom >= 0) this._builder.add(this._pFrom, this._pTo, this._pStyle);
    this._pFrom = -1;
    this.set = this._builder.finish();
    this.stale = false;
  }
}

/**
 * A highlighter in the plan's convenience form (§16), for third-party tokenizers. `update` returns
 * the range whose tokens changed (null when none); `tokens` lists the tokens of a range with scope
 * names. Adapters that care about allocation write to a TokenSink instead (`tokenSource`).
 */
export interface Highlighter {
  update(state: EditorState, changes: ChangeSet): { from: number; to: number } | null;
  tokens(from: number, to: number): Iterable<{ from: number; to: number; scope: string }>;
  dispose(): void;
}

/**
 * A synchronous, allocation-aware token source: writes the tokens of `[from, to)` for `state` in
 * document order. Called when the window is rebuilt (edits, scrolling past the window margin).
 */
export type TokenSource = (state: EditorState, from: number, to: number, sink: TokenSink) => void;

const range = new Float64Array(2);

/** @cold Highlighting from a TokenSource, rebuilt on every edit and when the viewport leaves the window. */
export function tokenSource(source: TokenSource): Extension {
  return ViewPlugin.define(
    (view) => {
      const w = new TokenWindow(view.state);
      const rebuild = (): void => {
        TokenWindow.range(view, range);
        w.begin(range[0]!, range[1]!);
        source(view.state, range[0]!, range[1]!, w);
        w.finish();
      };
      rebuild();
      return {
        window: w,
        update(u: ViewUpdate) {
          if (u.docChanged || w.themeChanged(u.state) || (u.viewportChanged && w.needs(u.view))) rebuild();
        },
      };
    },
    { decorations: (p) => p.window.set },
  );
}

/** @cold Highlighting from a Highlighter (the §16 interface), with scope names interned as they arrive. */
export function highlighter(create: (state: EditorState) => Highlighter): Extension {
  return ViewPlugin.define(
    (view): PluginValue & { window: TokenWindow } => {
      const h = create(view.state);
      const w = new TokenWindow(view.state);
      const rebuild = (): void => {
        TokenWindow.range(view, range);
        w.begin(range[0]!, range[1]!);
        for (const t of h.tokens(range[0]!, range[1]!)) w.add(t.from, t.to, scopes.intern(t.scope));
        w.finish();
      };
      rebuild();
      return {
        window: w,
        update(u: ViewUpdate) {
          let changed = false;
          for (let i = 0; i < u.transactions.length; i++) {
            const tr = u.transactions[i]!;
            if (!tr.docChanged) continue;
            w.map(tr.changes);
            if (h.update(tr.state, tr.changes) !== null) changed = true;
          }
          if (changed || w.themeChanged(u.state) || (u.viewportChanged && w.needs(u.view))) rebuild();
        },
        destroy() {
          h.dispose();
        },
      };
    },
    { decorations: (p) => p.window.set },
  );
}
