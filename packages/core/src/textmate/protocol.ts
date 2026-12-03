// Messages between glyphpad/lang-textmate and its worker. Types only: the main bundle imports none
// of the worker's code. Lines are numbered from 0; columns are UTF-16 offsets within a line.

/** A grammar in vscode-textmate's raw JSON form (`.tmLanguage.json`). */
export type RawGrammar = object;

/** Main thread to worker. */
export type ToWorker =
  | {
      type: 'init';
      /** Scope name of the document's grammar, such as `source.python`. */
      scopeName: string;
      /** Grammars by scope name: the document's, and any it includes or injects. */
      grammars: Record<string, RawGrammar>;
      /** URL of `onig.wasm`. */
      wasm: string;
      text: string;
    }
  /** Lines `[from, from + removed)` were replaced by `lines`; the document is now at `version`. */
  | { type: 'edit'; version: number; from: number; removed: number; lines: string[] }
  /** The main thread shows lines `[from, to)`: send their tokens once tokenized at `version`. */
  | { type: 'want'; version: number; from: number; to: number };

/** Worker to main thread. */
export type FromWorker =
  | {
      type: 'tokens';
      version: number;
      from: number;
      to: number;
      /** Per line: its token count, then (start, end, scope) triples. */
      data: Uint32Array;
      /** Scope names new since the last message, with ids from `scopeFirst` up. */
      scopeFirst: number;
      scopeNames: string[];
      /** Tokenized from the initial state because the lines are far past the tokenized ones: a guess, followed by the real tokens later. */
      provisional: boolean;
    }
  | { type: 'error'; message: string };
