// glyphpad/tooltip (plan §8.6): DOM tooltips anchored at document positions. The host positions
// them with `coordsAtPos`, keeps them in sync with scrolling, clamps them to the editor, and hides
// them while their anchor is scrolled out of view.
import { type EditorView, type Extension, Facet, ViewPlugin, type ViewUpdate } from './index.js';

export interface TooltipView {
  readonly dom: HTMLElement;
  mount?(): void;
  update?(update: ViewUpdate): void;
  destroy?(): void;
}

export interface Tooltip {
  /** Document position the tooltip points at. */
  readonly pos: number;
  /** Above the line instead of below it. */
  readonly above?: boolean;
  create(view: EditorView): TooltipView;
}

/**
 * Tooltips to show; `null` shows nothing (for `showTooltip.from(field, …)`). A tooltip object that
 * stays the same keeps its DOM. Include `tooltips` (or an extension that brings it) once.
 */
export const showTooltip = Facet.define<Tooltip | null>({ name: 'showTooltip' });

class TooltipHost {
  private readonly _layer: HTMLDivElement;
  private _tips: readonly (Tooltip | null)[] = [];
  private _views: { tip: Tooltip; view: TooltipView }[] = [];
  /** Tooltips from `hoverTooltip`, outside the state. */
  hover: Tooltip | null = null;
  private _hoverView: TooltipView | null = null;
  private readonly _off: (() => void)[] = [];

  constructor(private readonly _view: EditorView) {
    const layer = document.createElement('div');
    layer.className = 'glyphpad-tooltips';
    layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:10;font:13px system-ui,sans-serif';
    _view.dom.appendChild(layer);
    this._layer = layer;
    this._off.push(_view.on('scroll', () => this.position()), _view.on('theme', () => this._applyTheme()));
    this._applyTheme();
    this._sync();
  }

  update(u: ViewUpdate): void {
    if (u.view.state.facet(showTooltip) !== this._tips) this._sync();
    for (const t of this._views) t.view.update?.(u);
    this._hoverView?.update?.(u);
    if (u.docChanged || u.viewportChanged || u.geometryChanged || u.configChanged) this.position();
  }

  destroy(): void {
    for (const f of this._off) f();
    for (const t of this._views) t.view.destroy?.();
    this._hoverView?.destroy?.();
    this._layer.remove();
  }

  /** @cold Shows `tip` as the hover tooltip, or hides it with null. */
  setHover(tip: Tooltip | null): void {
    if (tip === this.hover) return;
    if (this._hoverView) {
      this._hoverView.destroy?.();
      this._hoverView.dom.remove();
      this._hoverView = null;
    }
    this.hover = tip;
    if (tip) {
      this._hoverView = this._mount(tip);
      this.position();
    }
  }

  /** @cold Places every tooltip next to its anchor. */
  position(): void {
    for (const t of this._views) this._place(t.tip, t.view.dom);
    if (this.hover && this._hoverView) this._place(this.hover, this._hoverView.dom);
  }

  private _place(tip: Tooltip, dom: HTMLElement): void {
    const view = this._view;
    const width = view.dom.clientWidth;
    const height = view.dom.clientHeight;
    if (tip.pos > view.state.doc.length) {
      dom.style.display = 'none';
      return;
    }
    const c = view.coordsAtPos(tip.pos);
    if (c.bottom < 0 || c.top > height) {
      dom.style.display = 'none';
      return;
    }
    dom.style.display = '';
    const w = dom.offsetWidth;
    const h = dom.offsetHeight;
    const left = Math.max(0, Math.min(c.left, width - w));
    const above = tip.above === true ? c.top - h >= 0 || c.bottom + h > height : c.bottom + h > height && c.top - h >= 0;
    const top = above ? c.top - h : c.bottom;
    dom.style.transform = `translate(${Math.round(left)}px,${Math.round(top)}px)`;
  }

  private _mount(tip: Tooltip): TooltipView {
    const v = tip.create(this._view);
    v.dom.classList.add('glyphpad-tooltip');
    v.dom.style.position = 'absolute';
    v.dom.style.left = v.dom.style.top = '0';
    v.dom.style.whiteSpace = 'pre';
    this._layer.appendChild(v.dom);
    v.mount?.();
    return v;
  }

  /** @cold Mounts new tooltips and removes the ones that left the facet. */
  private _sync(): void {
    const tips = this._view.state.facet(showTooltip);
    const next: { tip: Tooltip; view: TooltipView }[] = [];
    for (const tip of tips) {
      if (tip === null) continue;
      const prev = this._views.find((t) => t.tip === tip);
      next.push(prev ?? { tip, view: this._mount(tip) });
    }
    for (const t of this._views) {
      if (next.includes(t)) continue;
      t.view.destroy?.();
      t.view.dom.remove();
    }
    this._tips = tips;
    this._views = next;
    this.position();
  }

  /** @cold */
  private _applyTheme(): void {
    const t = this._view.theme;
    const s = this._layer.style;
    s.setProperty('--gp-background', t.background);
    s.setProperty('--gp-foreground', t.foreground);
    s.setProperty('--gp-gutter', t.gutter);
  }
}

const host = ViewPlugin.define((view) => new TooltipHost(view));

/** The view plugin that shows tooltips. */
export const tooltips: Extension = host;

/** Default look of a tooltip box; `hoverTooltip` content goes into one of these. */
export function tooltipBox(content: string | Node): HTMLElement {
  const dom = document.createElement('div');
  dom.style.cssText =
    'padding:3px 6px;border:1px solid var(--gp-gutter);border-radius:3px;background:var(--gp-background);color:var(--gp-foreground);box-shadow:0 2px 8px #0003;max-width:480px;white-space:pre-wrap';
  dom.append(content);
  return dom;
}

export type HoverSource = (view: EditorView, pos: number) => Tooltip | null | Promise<Tooltip | null>;

/**
 * @cold Shows the tooltip `source` returns for the position under a resting pointer, after `delay`
 * ms; it hides when the pointer leaves the editor or moves off the tooltip's word.
 */
export function hoverTooltip(source: HoverSource, options: { readonly delay?: number } = {}): Extension {
  const delay = options.delay ?? 300;
  const plugin = ViewPlugin.define((view) => {
    let timer = 0;
    let request = 0;
    let shownAt = -1;
    const hide = (): void => {
      clearTimeout(timer);
      request++;
      shownAt = -1;
      view.plugin(host)?.setHover(null);
    };
    const move = (e: PointerEvent): void => {
      if (e.pointerType === 'touch' || (e.target as HTMLElement).closest?.('.glyphpad-tooltip')) return;
      const r = view.dom.getBoundingClientRect();
      const pos = view.posAtCoords({ x: e.clientX - r.left, y: e.clientY - r.top });
      if (shownAt >= 0 && Math.abs(pos - shownAt) <= 1) return;
      if (shownAt >= 0) hide();
      clearTimeout(timer);
      const id = ++request;
      timer = setTimeout(async () => {
        const tip = await source(view, pos);
        if (id !== request) return;
        shownAt = tip ? pos : -1;
        view.plugin(host)?.setHover(tip);
      }, delay) as unknown as number;
    };
    view.dom.addEventListener('pointermove', move);
    view.dom.addEventListener('pointerleave', hide);
    view.dom.addEventListener('pointerdown', hide);
    return {
      update(u: ViewUpdate) {
        if (u.docChanged) hide();
      },
      destroy() {
        hide();
        view.dom.removeEventListener('pointermove', move);
        view.dom.removeEventListener('pointerleave', hide);
        view.dom.removeEventListener('pointerdown', hide);
      },
    };
  });
  return [host, plugin];
}
