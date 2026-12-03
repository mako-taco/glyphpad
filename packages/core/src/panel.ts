// glyphpad/panel (plan §8.6): DOM panels docked above or below the editor, such as a search bar or
// a status line. Panels take space from the canvas: the view's element shrinks, and its resize
// observer picks the new size up. Panels bind no keys; they publish context keys instead.
import { type EditorView, type Extension, Facet, ViewPlugin, type ViewUpdate } from './index.js';

export interface Panel {
  readonly dom: HTMLElement;
  /** Docked above the editor; default below. */
  readonly top?: boolean;
  /** After `dom` is in the document (focus an input here). */
  mount?(): void;
  /** Every view update while the panel is shown. */
  update?(update: ViewUpdate): void;
  destroy?(): void;
}

export type PanelConstructor = (view: EditorView) => Panel;

/**
 * Panels to show, in precedence order; `null` shows nothing (for `showPanel.from(field, …)`).
 * Include `panels` (or an extension that brings it, such as `search()`) once.
 */
export const showPanel = Facet.define<PanelConstructor | null>({ name: 'showPanel' });

const BAR = 'flex:0 0 auto;font:13px system-ui,sans-serif';

/** The focused element inside `dom`, if any. */
function keepFocus(dom: HTMLElement): HTMLElement | null {
  const a = dom.ownerDocument.activeElement;
  return a instanceof HTMLElement && dom.contains(a) ? a : null;
}

class PanelHost {
  private readonly _wrap: HTMLDivElement;
  private readonly _top: HTMLDivElement;
  private readonly _bottom: HTMLDivElement;
  private _ctors: readonly (PanelConstructor | null)[] = [];
  private _panels: Panel[] = [];
  private readonly _offTheme: () => void;

  constructor(private readonly _view: EditorView) {
    const dom = _view.dom;
    const wrap = document.createElement('div');
    wrap.className = 'glyphpad-wrap';
    wrap.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;overflow:hidden';
    this._top = document.createElement('div');
    this._bottom = document.createElement('div');
    this._top.className = 'glyphpad-panels glyphpad-panels-top';
    this._bottom.className = 'glyphpad-panels glyphpad-panels-bottom';
    this._top.style.cssText = this._bottom.style.cssText = BAR;
    // Moving an element drops focus from inside it; give it back.
    const focused = keepFocus(dom);
    dom.replaceWith(wrap);
    dom.style.flex = '1 1 auto';
    dom.style.minHeight = '0';
    dom.style.height = 'auto';
    wrap.append(this._top, dom, this._bottom);
    focused?.focus({ preventScroll: true });
    this._wrap = wrap;
    this._applyTheme();
    this._offTheme = _view.on('theme', () => this._applyTheme());
    this._sync();
  }

  update(u: ViewUpdate): void {
    if (u.view.state.facet(showPanel) !== this._ctors) this._sync();
    for (let i = 0; i < this._panels.length; i++) this._panels[i]!.update?.(u);
  }

  destroy(): void {
    this._offTheme();
    for (const p of this._panels) p.destroy?.();
    this._panels = [];
    const dom = this._view.dom;
    dom.style.flex = dom.style.minHeight = '';
    dom.style.height = '100%';
    if (dom.parentNode === this._wrap) {
      const focused = keepFocus(dom);
      this._wrap.replaceWith(dom);
      focused?.focus({ preventScroll: true });
    }
  }

  /** @cold Theme colors as CSS variables, inherited by every panel. */
  private _applyTheme(): void {
    const t = this._view.theme;
    const s = this._wrap.style;
    s.setProperty('--gp-background', t.background);
    s.setProperty('--gp-foreground', t.foreground);
    s.setProperty('--gp-selection', t.selection);
    s.setProperty('--gp-gutter', t.gutter);
    s.background = t.background;
    s.color = t.foreground;
  }

  /** @cold Creates panels whose constructor appeared and destroys those whose constructor left. */
  private _sync(): void {
    const ctors = this._view.state.facet(showPanel);
    const old = this._ctors;
    const kept: Panel[] = [];
    const mounted: Panel[] = [];
    for (const c of ctors) {
      if (c === null) continue;
      const i = old.indexOf(c);
      const prev = i >= 0 ? this._panels[old.slice(0, i).filter((x) => x !== null).length] : undefined;
      if (prev) kept.push(prev);
      else {
        const p = c(this._view);
        kept.push(p);
        mounted.push(p);
      }
    }
    for (const p of this._panels) if (!kept.includes(p)) p.destroy?.();
    this._top.replaceChildren(...kept.filter((p) => p.top === true).map((p) => p.dom));
    this._bottom.replaceChildren(...kept.filter((p) => p.top !== true).map((p) => p.dom));
    this._ctors = ctors;
    this._panels = kept;
    for (const p of mounted) p.mount?.();
  }
}

/** The view plugin that hosts panels. */
export const panels: Extension = ViewPlugin.define((view) => new PanelHost(view));
