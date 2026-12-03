import { parseColor } from '../soa/intern.js';

// Editor colors. Syntax and decoration styles come with the highlighting and
// decoration milestones; this is the base palette (CSS hex colors).

export interface Theme {
  background: string;
  foreground: string;
  /** Placeholder glyphs for control and invisible characters. */
  invisible: string;
  scrollbarThumb: string;
  scrollbarThumbActive: string;
  /** Selection background while the editor has focus. */
  selection: string;
  /** Selection background without focus. */
  selectionInactive: string;
  caret: string;
  /** Underline of IME composition text. */
  composition: string;
  /** Gutter text (line numbers) without a color of its own. */
  gutter: string;
}

export const lightTheme: Theme = {
  background: '#ffffff',
  foreground: '#1f2328',
  invisible: '#cf222e',
  scrollbarThumb: '#0000002e',
  scrollbarThumbActive: '#00000059',
  selection: '#add6ff',
  selectionInactive: '#e5ebf1',
  caret: '#000000',
  composition: '#1f2328',
  gutter: '#8c959f',
};

export const darkTheme: Theme = {
  background: '#1e1e1e',
  foreground: '#d4d4d4',
  invisible: '#f14c4c',
  scrollbarThumb: '#ffffff26',
  scrollbarThumbActive: '#ffffff4d',
  selection: '#264f78',
  selectionInactive: '#3a3d41',
  caret: '#aeafad',
  composition: '#d4d4d4',
  gutter: '#858585',
};

export interface ResolvedTheme {
  background: number;
  foreground: number;
  invisible: number;
  scrollbarThumb: number;
  scrollbarThumbActive: number;
  selection: number;
  selectionInactive: number;
  caret: number;
  composition: number;
  gutter: number;
  /** Coverage exponent: slightly heavier dark-on-light text (the M0 spike measured 95–97% ink). */
  gamma: number;
}

/** Cold. */
export function resolveTheme(t: Theme): ResolvedTheme {
  const bg = parseColor(t.background);
  const lum = 0.2126 * ((bg >>> 24) & 255) + 0.7152 * ((bg >>> 16) & 255) + 0.0722 * ((bg >>> 8) & 255);
  return {
    background: bg,
    foreground: parseColor(t.foreground),
    invisible: parseColor(t.invisible),
    scrollbarThumb: parseColor(t.scrollbarThumb),
    scrollbarThumbActive: parseColor(t.scrollbarThumbActive),
    selection: parseColor(t.selection),
    selectionInactive: parseColor(t.selectionInactive),
    caret: parseColor(t.caret),
    composition: parseColor(t.composition),
    gutter: parseColor(t.gutter),
    gamma: lum > 128 ? 0.85 : 1,
  };
}

/**
 * @cold The system colors of `forced-colors: active` (Windows High Contrast) as a theme, read from
 * an element under `host` because WebGL can't draw CSS system color keywords.
 */
export function systemColors(host: HTMLElement): Partial<Theme> {
  const probe = document.createElement('span');
  host.appendChild(probe);
  const hex = (keyword: string): string => {
    probe.style.color = keyword;
    const m = /(\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(probe).color);
    return m ? `#${[m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, '0')).join('')}` : '#000000';
  };
  const canvas = hex('Canvas');
  const text = hex('CanvasText');
  const highlight = hex('Highlight');
  const gray = hex('GrayText');
  probe.remove();
  return {
    background: canvas,
    foreground: text,
    invisible: text,
    scrollbarThumb: gray,
    scrollbarThumbActive: text,
    selection: highlight,
    selectionInactive: gray,
    caret: text,
    composition: text,
    gutter: gray,
  };
}
