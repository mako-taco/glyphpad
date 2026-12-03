import type { ChangeSet, TextBuffer } from 'glyphpad';
import type { Position, Range, TextDocumentContentChangeEvent } from './protocol.js';

// Conversions between document offsets and LSP positions. Both sides count UTF-16 code units and
// zero-based lines, so a position is the line of the offset and its distance from the line start.

/** The LSP position of `offset`. */
export function toPosition(doc: TextBuffer, offset: number): Position {
  const o = Math.max(0, Math.min(offset, doc.length));
  const line = doc.lineNumberAt(o);
  return { line, character: o - doc.lineStart(line) };
}

/** The offset of an LSP position; positions past a line's end or the last line clamp. */
export function fromPosition(doc: TextBuffer, pos: Position): number {
  if (pos.line < 0) return 0;
  if (pos.line >= doc.lineCount) return doc.length;
  const start = doc.lineStart(pos.line);
  return start + Math.max(0, Math.min(pos.character, doc.lineEnd(pos.line) - start));
}

export function toRange(doc: TextBuffer, from: number, to: number): Range {
  return { start: toPosition(doc, from), end: toPosition(doc, to) };
}

/** `{from, to}` offsets of an LSP range, ordered. */
export function fromRange(doc: TextBuffer, range: Range): { from: number; to: number } {
  const a = fromPosition(doc, range.start);
  const b = fromPosition(doc, range.end);
  return a <= b ? { from: a, to: b } : { from: b, to: a };
}

/**
 * @cold Incremental `didChange` events for `changes` applied to `startDoc`. They are listed last
 * change first: the server applies them in order, and each one's range, in `startDoc` coordinates,
 * is still valid because every change before it in the list lies further down the document.
 */
export function contentChanges(startDoc: TextBuffer, changes: ChangeSet): TextDocumentContentChangeEvent[] {
  const forward: TextDocumentContentChangeEvent[] = [];
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    forward.push({ range: toRange(startDoc, fromA, toA), text: inserted });
  });
  const out: TextDocumentContentChangeEvent[] = [];
  for (let i = forward.length - 1; i >= 0; i--) out.push(forward[i]!);
  return out;
}
