// The worker side of glyphpad/lang-textmate as a plain class: messages in, messages out, and a
// `step` the worker entry calls in time slices. Tests drive it directly in Node.

import { type IOnigLib, type IRawGrammar, Registry } from 'vscode-textmate';
import { LineTokenizer, packLines } from './tokenizer.js';
import type { FromWorker, ToWorker } from './protocol.js';

/** Lines of the wanted range past the tokenized ones beyond which the range is first guessed from the initial state. */
export const GUESS_GAP = 2000;

const NONE = 0;
const GUESSED = 1;
const SENT = 2;

export class TextMateSession {
  private _tok: LineTokenizer | null = null;
  private _queue: ToWorker[] = [];
  private _version = 0;
  private _wantFrom = 0;
  private _wantTo = 0;
  private _wantVersion = -1;
  private _sent = SENT;
  private _failed = false;

  constructor(
    private readonly _post: (msg: FromWorker, transfer: Transferable[]) => void,
    private readonly _onig: (wasmUrl: string) => Promise<IOnigLib>,
    /** Called when there is work for `step`. */
    private readonly _wake: () => void,
  ) {}

  handle(msg: ToWorker): void {
    if (this._failed) return;
    if (msg.type === 'init') {
      void this._init(msg);
      return;
    }
    if (this._tok === null) {
      this._queue.push(msg);
      return;
    }
    this._apply(msg);
    this._wake();
  }

  private async _init(msg: Extract<ToWorker, { type: 'init' }>): Promise<void> {
    try {
      const registry = new Registry({
        onigLib: this._onig(msg.wasm),
        loadGrammar: async (name) => (msg.grammars[name] as IRawGrammar | undefined) ?? null,
      });
      const grammar = await registry.loadGrammar(msg.scopeName);
      if (grammar === null) throw new Error(`no grammar for ${msg.scopeName}`);
      this._tok = new LineTokenizer(grammar, msg.text, msg.scopeName);
      for (const m of this._queue) this._apply(m);
      this._queue = [];
      this._wake();
    } catch (e) {
      this._failed = true;
      this._post({ type: 'error', message: e instanceof Error ? e.message : String(e) }, []);
    }
  }

  private _apply(msg: ToWorker): void {
    const tok = this._tok!;
    if (msg.type === 'edit') {
      tok.edit(msg.from, msg.removed, msg.lines);
      this._version = msg.version;
    } else if (msg.type === 'want') {
      this._wantFrom = msg.from;
      this._wantTo = Math.min(msg.to, tok.lineCount);
      this._wantVersion = msg.version;
      this._sent = NONE;
    }
  }

  /** Works until `deadline` (ms, `performance.now`). True while there is more to do. */
  step(deadline: number): boolean {
    const tok = this._tok;
    if (tok === null || this._failed) return false;
    if (this._sent !== SENT && this._wantVersion === this._version) {
      const from = this._wantFrom;
      const to = this._wantTo;
      if (this._sent === NONE && from > tok.validTo + GUESS_GAP) {
        this._send(from, to, tok.detached(from, to), true);
        this._sent = GUESSED;
      }
      if (!tok.tokenizeTo(to, deadline)) return true;
      this._send(from, to, packLines(tok, from, to), false);
      this._sent = SENT;
    }
    // Then the rest of the document, so later scrolls find their lines ready.
    if (tok.validTo < tok.lineCount) return !tok.tokenizeTo(tok.lineCount, deadline);
    return false;
  }

  private _send(from: number, to: number, data: Uint32Array, provisional: boolean): void {
    const fresh = this._tok!.scopes.takeNew();
    this._post(
      { type: 'tokens', version: this._version, from, to, data, scopeFirst: fresh.first, scopeNames: fresh.names, provisional },
      [data.buffer],
    );
  }
}
