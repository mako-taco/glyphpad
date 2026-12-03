// glyphpad/lang-textmate (plan §16): TextMate grammars through vscode-textmate and the oniguruma
// WASM, run in a Web Worker. The worker keeps the rule stack at each line start and retokenizes
// from the first changed line until a line ends in the state it ended in before; this side sends
// edits as whole lines, asks for the lines around the viewport, and draws what comes back into a
// token window. Until new tokens arrive the window is mapped through edits, so colors don't flash.

import {
  type ChangeSet,
  type EditorView,
  type Extension,
  Facet,
  logException,
  type PluginValue,
  type TextBuffer,
  type Transaction,
  ViewPlugin,
  type ViewUpdate,
} from './index.js';
import { scope, TokenWindow, WINDOW_MARGIN } from './highlight.js';
import type { FromWorker, RawGrammar, ToWorker } from './textmate/protocol.js';

export type { FromWorker, RawGrammar, ToWorker } from './textmate/protocol.js';

/** What the plugin needs of a Worker (tests pass a fake). */
export interface WorkerLike {
  /** Sends a message to the worker. */
  postMessage(msg: ToWorker, transfer?: Transferable[]): void;
  /** Listens for the worker's messages. */
  addEventListener(type: 'message', listener: (e: { data: FromWorker }) => void): void;
  /** Stops listening. */
  removeEventListener(type: 'message', listener: (e: { data: FromWorker }) => void): void;
  /** Stops the worker. */
  terminate(): void;
}

/** Configuration of `textmate()`. */
export interface TextMateConfig {
  /** Scope name of the grammar, such as `source.python`. */
  scopeName: string;
  /** The grammar (`.tmLanguage.json` contents), or a function that loads it. */
  grammar: RawGrammar | (() => Promise<RawGrammar>);
  /** Grammars it includes or injects, by scope name. */
  grammars?: Record<string, RawGrammar>;
  /** URL of the worker script. Default: `lang-textmate.worker.js` beside this module. */
  workerUrl?: string | URL;
  /** URL of `onig.wasm`. Default: beside this module. */
  wasmUrl?: string | URL;
  /** Creates the worker, for hosts that bundle it themselves (and for tests). */
  createWorker?: () => WorkerLike;
}

/** The plugin's state, readable with `view.plugin(textmatePlugin)`. */
export class TextMateHighlight implements PluginValue {
  /** The tokens drawn now, around the viewport. */
  readonly window: TokenWindow;
  private _worker: WorkerLike | null = null;
  /** Bumped per document-changing transaction; tokens of an older version are dropped. */
  private _version = 0;
  private _ready = false;
  /** Worker scope ids to page scope ids. */
  private _ids = new Int32Array(64);
  private _wantFrom = -1;
  private _wantTo = -1;
  private _wantVersion = -1;
  private _last: Extract<FromWorker, { type: 'tokens' }> | null = null;
  // Line groups of one transaction's changes: old from/to line, new from/to line.
  private _groups: number[] = [];
  private _a: TextBuffer | null = null;
  private _b: TextBuffer | null = null;

  constructor(
    private readonly _view: EditorView,
    private _config: TextMateConfig | null,
  ) {
    this.window = new TokenWindow(_view.state);
    this._start();
  }

  /** @cold Starts a worker for the current configuration. */
  private _start(): void {
    const config = this._config;
    if (config === null) return;
    const worker =
      config.createWorker?.() ??
      (new Worker(config.workerUrl ?? new URL('./lang-textmate.worker.js', import.meta.url), { type: 'module' }) as unknown as WorkerLike);
    this._worker = worker;
    worker.addEventListener('message', this._onMessage);
    const wasm = String(config.wasmUrl ?? new URL('./onig.wasm', import.meta.url));
    const start = (grammar: RawGrammar): void => {
      if (this._worker !== worker) return;
      const grammars = { ...config.grammars, [config.scopeName]: grammar };
      this._post({ type: 'init', scopeName: config.scopeName, grammars, wasm, text: this._view.state.doc.toString() });
      this._ready = true;
      this._want(true);
    };
    const g = config.grammar;
    if (typeof g === 'function') {
      (g as () => Promise<RawGrammar>)().then(start, (e: unknown) => logException(this._view.state, e, 'lang-textmate'));
    } else start(g);
  }

  /** @cold Stops the worker; the tokens drawn so far are dropped. */
  private _stop(): void {
    const w = this._worker;
    if (w === null) return;
    w.removeEventListener('message', this._onMessage);
    w.terminate();
    this._worker = null;
    this._ready = false;
    this._last = null;
    this._wantVersion = -1;
    this._ids = new Int32Array(64);
  }

  /** Sends edits and viewport changes to the worker; restarts it when the configuration changes. */
  update(u: ViewUpdate): void {
    const config = u.state.facet(textmateConfig);
    if (config !== this._config) {
      // A new grammar: restart with the current document.
      this._stop();
      this._config = config;
      this.window.begin(0, 0);
      this.window.finish();
      this._start();
      return;
    }
    let changed = false;
    for (let i = 0; i < u.transactions.length; i++) {
      const tr = u.transactions[i]!;
      if (!tr.docChanged) continue;
      this.window.map(tr.changes);
      if (this._ready) this._sendEdits(tr);
      changed = true;
    }
    if (changed) this._version++;
    if (this.window.themeChanged(u.state) && this._last !== null && this._last.version === this._version) {
      this._build(this._last);
    }
    if (changed || u.viewportChanged) this._want(changed);
  }

  /** Terminates the worker. */
  destroy(): void {
    this._stop();
  }

  private _post(msg: ToWorker): void {
    this._worker?.postMessage(msg);
  }

  /** Asks for the lines around the viewport, unless the last request covers them at this version. */
  private _want(force: boolean): void {
    if (!this._ready) return;
    const view = this._view;
    const n = view.state.doc.lineCount;
    const vis = view.visibleLines;
    if (!force && this._wantVersion === this._version && vis.from >= this._wantFrom && vis.to < this._wantTo) return;
    this._wantFrom = Math.max(0, vis.from - WINDOW_MARGIN);
    this._wantTo = Math.min(n, vis.to + WINDOW_MARGIN + 1);
    this._wantVersion = this._version;
    this._post({ type: 'want', version: this._version, from: this._wantFrom, to: this._wantTo });
  }

  private readonly _visit = (fromA: number, toA: number, fromB: number, toB: number): void => {
    const a = this._a!;
    const b = this._b!;
    const g = this._groups;
    const la0 = a.lineNumberAt(fromA);
    const la1 = a.lineNumberAt(toA);
    const lb1 = b.lineNumberAt(toB);
    // Changes on the same line join one group, so each group replaces whole lines.
    if (g.length > 0 && la0 <= g[g.length - 3]!) {
      if (la1 > g[g.length - 3]!) g[g.length - 3] = la1;
      g[g.length - 1] = lb1;
      return;
    }
    g.push(la0, la1, b.lineNumberAt(fromB), lb1);
  };

  /** Sends a transaction's changes as line replacements, last first so earlier line numbers hold. */
  private _sendEdits(tr: Transaction): void {
    const changes: ChangeSet = tr.changes;
    this._a = tr.startState.doc;
    const b = (this._b = tr.state.doc);
    this._groups.length = 0;
    changes.iterChanges(this._visit);
    const g = this._groups;
    const version = this._version + 1;
    for (let i = g.length - 4; i >= 0; i -= 4) {
      const lines: string[] = [];
      for (let l = g[i + 2]!; l <= g[i + 3]!; l++) lines.push(b.sliceString(b.lineStart(l), b.lineEnd(l)));
      this._post({ type: 'edit', version, from: g[i]!, removed: g[i + 1]! - g[i]! + 1, lines });
    }
    this._a = this._b = null;
  }

  private readonly _onMessage = (e: { data: FromWorker }): void => this._receive(e.data);

  private _receive(msg: FromWorker): void {
    if (msg.type === 'error') {
      logException(this._view.state, new Error(`lang-textmate: ${msg.message}`), 'lang-textmate');
      return;
    }
    // Scope names arrive once, so they are interned even from tokens that are dropped.
    const names = msg.scopeNames;
    if (names.length > 0) {
      const need = msg.scopeFirst + names.length;
      if (need > this._ids.length) {
        const next = new Int32Array(Math.max(need, this._ids.length * 2));
        next.set(this._ids);
        this._ids = next;
      }
      for (let i = 0; i < names.length; i++) this._ids[msg.scopeFirst + i] = scope(names[i]!);
    }
    if (msg.version !== this._version) return;
    this._last = msg;
    this._build(msg);
    this._view.requestFrame();
    // The viewport may have moved past the lines asked for while they were tokenized.
    this._want(false);
  }

  private _build(msg: Extract<FromWorker, { type: 'tokens' }>): void {
    const doc = this._view.state.doc;
    const to = Math.min(msg.to, doc.lineCount);
    const w = this.window;
    if (to <= msg.from) return;
    w.begin(doc.lineStart(msg.from), doc.lineEnd(to - 1));
    const data = msg.data;
    const ids = this._ids;
    let o = 0;
    for (let l = msg.from; l < to && o < data.length; l++) {
      const count = data[o++]!;
      const start = doc.lineStart(l);
      for (let k = 0; k < count; k++, o += 3) w.add(start + data[o]!, start + data[o + 1]!, ids[data[o + 2]!]!);
    }
    w.finish();
  }
}

/** The grammar configuration; the first one provided wins. */
export const textmateConfig = Facet.define<TextMateConfig, TextMateConfig | null>({
  name: 'textmateConfig',
  combine: (values) => values[0] ?? null,
});

/** The plugin, for `view.plugin(textmatePlugin)` (its `window` holds the current tokens). */
export const textmatePlugin = ViewPlugin.define(
  (view) => new TextMateHighlight(view, view.state.facet(textmateConfig)),
  { decorations: (p) => p.window.set },
);

/** @cold Highlighting with a TextMate grammar, tokenized in a worker. */
export function textmate(config: TextMateConfig): Extension {
  return [textmateConfig.of(config), textmatePlugin.extension];
}
