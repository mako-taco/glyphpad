import type { ChangeSet } from '../state/change-set.js';
import type { TextBuffer } from '../text/piece-tree.js';

// Double-buffered dirty set (plan §3.1, stage 1). Event handlers write into the front set; the
// frame swaps it with the back set and drains that one, so input arriving during a frame (re-entrant
// dispatches) lands in the next frame's set.

/** Scroll position changed (uniforms, row window). */
export const DIRTY_VIEWPORT = 1;
/** Canvas size changed. */
export const DIRTY_SIZE = 2;
/** Everything must be laid out again (font, DPR, theme, document replaced). */
export const DIRTY_ALL = 4;
/** Scrollbar geometry or state changed. */
export const DIRTY_SCROLLBARS = 8;
/** Selection, caret (blink) or composition changed: the rectangle layers are rebuilt. */
export const DIRTY_SELECTION = 16;

export class DirtySet {
  flags = 0;
  /** Transactions coalesced into this set. */
  transactions = 0;
  /** Document changes in order, each with the document it applies to. */
  readonly changes: ChangeSet[] = [];
  readonly docsBefore: TextBuffer[] = [];

  /** @hot */
  addChange(changes: ChangeSet, docBefore: TextBuffer): void {
    this.changes.push(changes);
    this.docsBefore.push(docBefore);
  }

  /** @hot */
  clear(): void {
    this.flags = 0;
    this.transactions = 0;
    if (this.changes.length > 0) {
      this.changes.length = 0;
      this.docsBefore.length = 0;
    }
  }
}

export class DoubleDirtySet {
  front = new DirtySet();
  back = new DirtySet();

  /** @hot Swaps the sets: returns the one to drain; new input goes to the cleared other one. */
  swap(): DirtySet {
    const drained = this.front;
    this.front = this.back;
    this.front.clear();
    this.back = drained;
    return drained;
  }
}
