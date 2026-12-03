// Messages between glyphpad/lang-lezer and its parse worker (glyphpad/lang-lezer-worker). Types
// only. Positions are UTF-16 offsets in the document.

/** Main thread to worker. */
export type LezerToWorker =
  | { type: 'init'; text: string }
  /**
   * One transaction's changes, as `iterChanges` visits them: (fromA, toA, fromB, toB) per change in
   * `ranges`, and the inserted text of each in `inserted`. The document is now at `version`.
   */
  | { type: 'edit'; version: number; ranges: number[]; inserted: string[] }
  /** The main thread shows `[from, to)`: send its tokens once parsed at `version`. */
  | { type: 'want'; version: number; from: number; to: number };

/** Worker to main thread. */
export type LezerFromWorker =
  | {
      type: 'tokens';
      version: number;
      from: number;
      to: number;
      /** (from, to, scope id) per token, absolute positions. */
      data: Uint32Array;
      /** Scope names new since the last message, with ids from `scopeFirst` up. */
      scopeFirst: number;
      scopeNames: string[];
      /** Bracket tokens in `[from, to)` as (position, partner or -1), sorted by position. */
      brackets: Int32Array;
      /** Parsed on its own because `from` is far past the main parse: a guess, the real tokens follow. */
      provisional: boolean;
    }
  | { type: 'error'; message: string };
