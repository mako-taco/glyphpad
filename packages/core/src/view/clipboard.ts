import type { ChangeSpec } from '../state/change-set.js';
import { SelectionBuilder } from '../state/selection.js';
import type { EditorState, TransactionSpec } from '../state/transaction.js';

// Clipboard (plan §14). Copy writes text/plain (ranges joined with '\n') plus a private payload
// that keeps the per-range split and line-wise flag, so pasting back into an editor with the same
// number of cursors distributes the ranges and a line-wise copy pastes above the cursor lines.
// Cold: runs once per clipboard event.

export const CLIPBOARD_MIME = 'application/x-glyphpad';

export interface ClipboardPayload {
  readonly text: string;
  /** One entry per copied range (per line for a line-wise copy). */
  readonly ranges: readonly string[];
  /** Copied with empty selections: whole lines, pasted above the cursor lines. */
  readonly lineWise: boolean;
}

/** The cursor lines, line-wise (`copyLine`, and copy with empty selections). */
export function copyLinesPayload(state: EditorState): ClipboardPayload {
  const sel = state.selection;
  const doc = state.doc;
  const ranges: string[] = [];
  let lastLine = -1;
  for (let i = 0; i < sel.count; i++) {
    const line = doc.lineNumberAt(sel.head(i));
    if (line === lastLine) continue;
    lastLine = line;
    ranges.push(doc.sliceString(doc.lineStart(line), doc.lineEnd(line)) + '\n');
  }
  return { text: ranges.join(''), ranges, lineWise: true };
}

/** What copy puts on the clipboard: the selected ranges, or the cursor lines when every range is empty. */
export function copyPayload(state: EditorState): ClipboardPayload {
  const sel = state.selection;
  const doc = state.doc;
  const ranges: string[] = [];
  let empty = true;
  for (let i = 0; i < sel.count; i++) if (!sel.isEmpty(i)) empty = false;
  if (empty) return copyLinesPayload(state);
  for (let i = 0; i < sel.count; i++) {
    if (!sel.isEmpty(i)) ranges.push(doc.sliceString(sel.from(i), sel.to(i)));
  }
  return { text: ranges.join('\n'), ranges, lineWise: false };
}

/** The deletion half of cut: the selected ranges, or the cursor lines for a line-wise cut. */
export function cutSpec(state: EditorState, payload: ClipboardPayload): TransactionSpec {
  const sel = state.selection;
  const doc = state.doc;
  const changes: { from: number; to: number }[] = [];
  if (payload.lineWise) {
    let lastLine = -1;
    for (let i = 0; i < sel.count; i++) {
      const line = doc.lineNumberAt(sel.head(i));
      if (line === lastLine) continue;
      lastLine = line;
      const last = line === doc.lineCount - 1;
      // The last line takes the line break before it instead.
      let from = last && line > 0 ? doc.lineStart(line) - 1 : doc.lineStart(line);
      const to = last ? doc.lineEnd(line) : doc.lineStart(line + 1);
      const prev = changes[changes.length - 1];
      if (prev && prev.to >= from) {
        from = last && prev.from > 0 ? prev.from - 1 : prev.from;
        changes.pop();
      }
      changes.push({ from, to });
    }
  } else {
    for (let i = 0; i < sel.count; i++) if (!sel.isEmpty(i)) changes.push({ from: sel.from(i), to: sel.to(i) });
  }
  return { changes, userEvent: 'delete.cut', scrollIntoView: true };
}

/**
 * The paste transaction for `text`. `payload` is the private clipboard data when it matches
 * `text`. Ranges are distributed one per cursor when the counts match (a multi-range copy, or one
 * line of plain text per cursor); otherwise every cursor gets the whole text.
 */
export function pasteSpec(state: EditorState, text: string, payload: ClipboardPayload | null): TransactionSpec | null {
  const sel = state.selection;
  const doc = state.doc;
  const clean = text.replace(/\r\n?/g, '\n');
  if (clean.length === 0) return null;
  const n = sel.count;
  let parts: readonly string[] | null = null;
  if (payload && payload.ranges.length === n && n > 1) parts = payload.ranges;
  else if (!payload && n > 1) {
    const lines = clean.split('\n');
    if (lines.length === n) parts = lines;
  }
  const changes: ChangeSpec[] = [];
  const sels = new SelectionBuilder();
  let delta = 0;
  if (payload?.lineWise) {
    let allEmpty = true;
    for (let i = 0; i < n; i++) if (!sel.isEmpty(i)) allEmpty = false;
    if (allEmpty) {
      let lastLine = -1;
      for (let i = 0; i < n; i++) {
        const head = sel.head(i);
        const line = doc.lineNumberAt(head);
        const insert = parts ? parts[i]! : clean;
        if (line !== lastLine) {
          changes.push({ from: doc.lineStart(line), insert });
          delta += insert.length;
          lastLine = line;
        }
        sels.add(head + delta);
      }
      return { changes, selection: sels.finish(sel.main), userEvent: 'input.paste', scrollIntoView: true };
    }
  }
  for (let i = 0; i < n; i++) {
    const insert = parts ? parts[i]! : clean;
    const from = sel.from(i);
    const to = sel.to(i);
    changes.push({ from, to, insert });
    delta += insert.length - (to - from);
    sels.add(to + delta);
  }
  return { changes, selection: sels.finish(sel.main), userEvent: 'input.paste', scrollIntoView: true };
}

/** @cold Parses the private payload; null when it's missing, malformed or for different text. */
export function readPayload(json: string, text: string): ClipboardPayload | null {
  if (!json) return null;
  try {
    const p = JSON.parse(json) as Partial<ClipboardPayload>;
    if (typeof p.text !== 'string' || !Array.isArray(p.ranges) || p.text.replace(/\r\n?/g, '\n') !== text.replace(/\r\n?/g, '\n')) return null;
    return { text: p.text, ranges: p.ranges.map(String), lineWise: p.lineWise === true };
  } catch {
    return null;
  }
}
