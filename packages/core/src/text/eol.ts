export type LineEnding = '\n' | '\r\n' | '\r';

const CR = 13;

/** Normalizes CRLF and lone CR to LF. Returns the input unchanged (no allocation) when it has no CR. */
export function normalizeEol(text: string): string {
  if (text.indexOf('\r') < 0) return text;
  return text.replace(/\r\n?/g, '\n');
}

/** Detects the line ending style from the first line break in `text`. Defaults to LF. */
export function detectEol(text: string): LineEnding {
  const lf = text.indexOf('\n');
  const cr = text.indexOf('\r');
  if (cr < 0) return '\n';
  if (lf < 0 || cr < lf) return text.charCodeAt(cr + 1) === 10 ? '\r\n' : '\r';
  return '\n';
}

export function hasCr(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === CR) return true;
  return false;
}
