// glyphpad/gutter (plan §8.5): gutters built on the core gutter API.
import { type EditorView, type Extension, gutter } from './index.js';

export interface LineNumberConfig {
  /** Minimum width in digits. Default 2. */
  readonly minDigits?: number;
  /** CSS hex color; defaults to the theme's `gutter`. */
  readonly color?: string;
}

/** @hot Decimal digits of a positive integer. */
function digits(n: number): number {
  let d = 1;
  while (n >= 10) {
    n = (n / 10) | 0;
    d++;
  }
  return d;
}

/** @cold Line numbers, right-aligned, as wide as the largest one. */
export function lineNumbers(config: LineNumberConfig = {}): Extension {
  const min = config.minDigits ?? 2;
  return gutter({
    id: 'lineNumbers',
    width: (view: EditorView) => Math.max(min, digits(view.state.doc.lineCount)),
    align: 'right',
    color: config.color,
    lineText(_view, line, out) {
      let n = line + 1;
      const len = digits(n);
      for (let i = len - 1; i >= 0; i--) {
        out[i] = 48 + (n % 10);
        n = (n / 10) | 0;
      }
      return len;
    },
  });
}
