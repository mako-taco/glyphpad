import type { AtlasFont } from '../render/atlas.js';

// Font metrics (plan §5.1), measured once per (font, size, DPR). Cells and lines are snapped to
// device pixels; the baseline comes from a DOM probe, because the half-leading formula from font
// metrics was a device pixel off the DOM in most size/DPR combinations (M0 spike).

export interface FontOptions {
  /** CSS font stack. Default `"JetBrains Mono", "Fira Code", Menlo, Consolas, "DejaVu Sans Mono", monospace`. */
  family?: string;
  /** Font size in CSS px. Default 14. */
  size?: number;
  /** Line height as a multiple of the size. Default 1.4. */
  lineHeight?: number;
}

export interface GridMetrics extends AtlasFont {
  readonly dpr: number;
  readonly sizeCss: number;
  readonly lineHeightCss: number;
  /** Natural advance of `M` in CSS px (before snapping). */
  readonly advanceCss: number;
  /** All probe characters share one advance. */
  readonly monospace: boolean;
}

export const DEFAULT_FAMILY = '"JetBrains Mono", "Fira Code", Menlo, Consolas, "DejaVu Sans Mono", monospace';
const PROBES = ['i', 'M', '0', '_', 'W'];

let measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

/** Cold: measures the grid for `font` at `dpr`; `host` is an attached element for the DOM probe. */
export function measureFont(font: FontOptions, dpr: number, host: HTMLElement): GridMetrics {
  const family = font.family ?? DEFAULT_FAMILY;
  const sizeCss = font.size ?? 14;
  const lineHeightCss = Math.round(sizeCss * (font.lineHeight ?? 1.4));
  const sizePx = sizeCss * dpr;
  measureCtx ??= (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas')).getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D;
  const ctx = measureCtx;
  ctx.font = `${sizePx}px ${family}`;
  const advance = ctx.measureText('M').width;
  let monospace = true;
  for (const p of PROBES) if (Math.abs(ctx.measureText(p).width - advance) > 0.01) monospace = false;
  if (!monospace && __DEV__) console.warn(`glyphpad: font "${family}" is not monospace; laying out on the grid with the M advance`);

  const probe = document.createElement('div');
  probe.style.cssText = `position:absolute;visibility:hidden;left:0;top:0;white-space:pre;font:${sizeCss}px/${lineHeightCss}px ${family};font-variant-ligatures:none`;
  const mark = document.createElement('span');
  mark.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
  probe.appendChild(mark);
  probe.appendChild(document.createTextNode('M'));
  host.appendChild(probe);
  const baselineCss = mark.getBoundingClientRect().top - probe.getBoundingClientRect().top;
  probe.remove();

  return {
    family,
    sizePx,
    cellW: Math.max(1, Math.round(advance)),
    lineH: Math.max(1, Math.round(lineHeightCss * dpr)),
    baseline: Math.round(baselineCss * dpr),
    dpr,
    sizeCss,
    lineHeightCss,
    advanceCss: advance / dpr,
    monospace,
  };
}
