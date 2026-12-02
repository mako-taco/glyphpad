import { parseColor } from '../soa/intern.js';

// Editor colors for the M2 renderer. Syntax and decoration styles come with the highlighting and
// decoration milestones; this is the base palette (CSS hex colors).

export interface Theme {
  background: string;
  foreground: string;
  /** Placeholder glyphs for control and invisible characters. */
  invisible: string;
  scrollbarThumb: string;
  scrollbarThumbActive: string;
}

export const lightTheme: Theme = {
  background: '#ffffff',
  foreground: '#1f2328',
  invisible: '#cf222e',
  scrollbarThumb: '#0000002e',
  scrollbarThumbActive: '#00000059',
};

export const darkTheme: Theme = {
  background: '#1e1e1e',
  foreground: '#d4d4d4',
  invisible: '#f14c4c',
  scrollbarThumb: '#ffffff26',
  scrollbarThumbActive: '#ffffff4d',
};

export interface ResolvedTheme {
  background: number;
  foreground: number;
  invisible: number;
  scrollbarThumb: number;
  scrollbarThumbActive: number;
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
    gamma: lum > 128 ? 0.85 : 1,
  };
}
