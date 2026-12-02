import { WIDTH_RUNS } from './width-data.js';

// Cell classes of code points (plan §5.2), decoded once from the generated run table.

/** Joins the preceding grapheme (combining marks, ZWJ, variation selectors, emoji modifiers). */
export const CELL_EXTEND = 0;
export const CELL_NARROW = 1;
/** East Asian Wide/Fullwidth and emoji presentation: two cells. */
export const CELL_WIDE = 2;
/** Control and invisible characters, drawn as one-cell placeholders (Trojan Source review). */
export const CELL_INVISIBLE = 3;
/** Regional indicator: two cells as a flag pair, one alone. */
export const CELL_REGIONAL = 4;

const LATIN_END = 0x300;
const latin = new Uint8Array(LATIN_END);
let runStart = new Uint32Array(0);
let runClass = new Uint8Array(0);

/** @cold */
function decode(): void {
  let count = 0;
  for (let i = 0; i < WIDTH_RUNS.length; i++) if (b64(WIDTH_RUNS.charCodeAt(i)) < 32) count++;
  runStart = new Uint32Array(count);
  runClass = new Uint8Array(count);
  let cp = 0;
  let n = 0;
  let v = 0;
  let scale = 1;
  for (let i = 0; i < WIDTH_RUNS.length; i++) {
    const d = b64(WIDTH_RUNS.charCodeAt(i));
    v += (d & 31) * scale;
    if (d >= 32) {
      scale *= 32;
      continue;
    }
    runStart[n] = cp;
    runClass[n] = v % 8;
    cp += Math.floor(v / 8);
    n++;
    v = 0;
    scale = 1;
  }
  for (let c = 0; c < LATIN_END; c++) latin[c] = lookup(c);
}

/** @cold */
function b64(c: number): number {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  return c === 43 ? 62 : 63;
}

/** @hot */
function lookup(cp: number): number {
  let lo = 0;
  let hi = runStart.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (runStart[mid]! <= cp) lo = mid;
    else hi = mid - 1;
  }
  return runClass[lo]!;
}

decode();

/** @hot Cell class of a code point (one of the CELL_* constants). */
export function cellClass(cp: number): number {
  return cp < LATIN_END ? latin[cp]! : lookup(cp);
}
