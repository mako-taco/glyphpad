/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createOnigScanner, createOnigString, loadWASM } from 'vscode-oniguruma';
import { type IGrammar, type IOnigLib, type IRawGrammar, Registry } from 'vscode-textmate';
import { beforeAll, describe, expect, it } from 'vitest';
import { syntaxTheme, type SyntaxTheme, type TokenWindow } from '../src/highlight.js';
import { Compartment, EditorState, type EditorView, styles, type ViewUpdate } from '../src/index.js';
import { textmate, type WorkerLike } from '../src/lang-textmate.js';
import type { FromWorker, ToWorker } from '../src/textmate/protocol.js';
import { GUESS_GAP, TextMateSession } from '../src/textmate/session.js';
import { LineTokenizer, packLines } from '../src/textmate/tokenizer.js';
import { viewPlugin } from '../src/view/plugin.js';

const require = createRequire(import.meta.url);
const python = JSON.parse(readFileSync(require.resolve('tm-grammars/grammars/python.json'), 'utf8')) as IRawGrammar;

let onig: Promise<IOnigLib> | null = null;
function loadOnig(): Promise<IOnigLib> {
  onig ??= loadWASM(readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')).buffer as ArrayBuffer).then(() => ({ createOnigScanner, createOnigString }));
  return onig;
}

let grammar: IGrammar;
beforeAll(async () => {
  const registry = new Registry({ onigLib: loadOnig(), loadGrammar: async (name) => (name === 'source.python' ? python : null) });
  grammar = (await registry.loadGrammar('source.python'))!;
});

const FOREVER = 1e15;

/** A line's tokens as [text, scope] pairs. */
function lineTokens(t: LineTokenizer, line: number): [string, string][] {
  const names = new Map<number, string>();
  const tk = t.tokens(line)!;
  const out: [string, string][] = [];
  // Interned names in order of first use.
  const all = (t.scopes as unknown as { _ids: Map<string, number> })._ids;
  for (const [n, id] of all) names.set(id, n);
  for (let i = 0; i < tk.length; i += 3) out.push([t.lines[line]!.slice(tk[i]!, tk[i + 1]!), names.get(tk[i + 2]!)!]);
  return out;
}

describe('LineTokenizer', () => {
  it('tokenizes lines with scope stacks, without the root and meta scopes', () => {
    const t = new LineTokenizer(grammar, 'def f(x):\n    return "hi"  # done', 'source.python');
    expect(t.tokenizeTo(2, FOREVER)).toBe(true);
    const first = lineTokens(t, 0);
    expect(first).toContainEqual(['def', 'storage.type.function.python']);
    expect(first).toContainEqual(['f', 'entity.name.function.python']);
    const second = lineTokens(t, 1);
    expect(second).toContainEqual(['return', 'keyword.control.flow.python']);
    expect(second.some(([text, s]) => text === 'hi' && s.startsWith('string.quoted'))).toBe(true);
    expect(second.some(([text, s]) => text === ' done' && s.startsWith('comment.line'))).toBe(true);
    for (const [, s] of [...first, ...second]) {
      expect(s).not.toMatch(/(^| )meta\./);
      expect(s).not.toMatch(/source\.python/);
    }
  });

  it('retokenizes from an edit until a line ends in its old state', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `x${i} = ${i}`);
    const t = new LineTokenizer(grammar, lines.join('\n'), 'source.python');
    t.tokenizeTo(50, FOREVER);
    const after = t.tokens(30);
    t.edit(10, 1, ['x10 = 11']);
    expect(t.validTo).toBe(10);
    t.tokenizeTo(50, FOREVER);
    // The state after line 10 is unchanged, so line 30 kept its tokens.
    expect(t.tokens(30)).toBe(after);
    // Opening a triple-quoted string changes every line after it.
    t.edit(10, 1, ['x10 = """']);
    t.tokenizeTo(50, FOREVER);
    expect(lineTokens(t, 30)[0]![1]).toMatch(/^string\.quoted/);
    t.edit(10, 1, ['x10 = 10']);
    t.tokenizeTo(50, FOREVER);
    expect(lineTokens(t, 30)[0]![1]).not.toMatch(/^string/);
  });

  it('handles removed lines and inserted lines', () => {
    const t = new LineTokenizer(grammar, 'a = """\nb\n"""\nc = 1', 'source.python');
    t.tokenizeTo(4, FOREVER);
    expect(lineTokens(t, 3)[0]![1]).not.toMatch(/^string/);
    // Drop the closing quotes: line 3 is now inside the string.
    t.edit(2, 1, []);
    t.tokenizeTo(3, FOREVER);
    expect(t.lineCount).toBe(3);
    expect(lineTokens(t, 2)[0]![1]).toMatch(/^string/);
    t.edit(1, 1, ['b', '"""']);
    t.tokenizeTo(4, FOREVER);
    expect(lineTokens(t, 3)[0]![1]).not.toMatch(/^string/);
  });

  it('stops at the deadline and resumes', () => {
    const t = new LineTokenizer(grammar, Array.from({ length: 2000 }, (_, i) => `v${i} = "s"`).join('\n'), 'source.python');
    expect(t.tokenizeTo(2000, 0)).toBe(false);
    expect(t.validTo).toBeGreaterThan(0);
    expect(t.validTo).toBeLessThan(2000);
    expect(t.tokenizeTo(2000, FOREVER)).toBe(true);
    expect(packLines(t, 0, 3)[0]).toBe(t.tokens(0)!.length / 3);
  });
});

function session(text: string): { s: TextMateSession; out: FromWorker[]; run(): Promise<void> } {
  const out: FromWorker[] = [];
  const s = new TextMateSession((m) => out.push(m), loadOnig, () => {});
  s.handle({ type: 'init', scopeName: 'source.python', grammars: { 'source.python': python }, wasm: '', text });
  return {
    s,
    out,
    async run() {
      // Lets the async init finish, then works to completion.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      while (s.step(FOREVER));
    },
  };
}
describe('TextMateSession', () => {


  it('answers a want with tokens and new scope names, at the latest version', async () => {
    const { s, out, run } = session('x = 1\ny = "a"');
    s.handle({ type: 'want', version: 0, from: 0, to: 2 });
    s.handle({ type: 'edit', version: 1, from: 0, removed: 1, lines: ['x = 2'] });
    await run();
    // The want was for version 0 and the document moved on: nothing is sent for it.
    expect(out).toHaveLength(0);
    s.handle({ type: 'want', version: 1, from: 0, to: 2 });
    while (s.step(FOREVER));
    expect(out).toHaveLength(1);
    const m = out[0]!;
    if (m.type !== 'tokens') throw new Error('expected tokens');
    expect(m.version).toBe(1);
    expect(m.provisional).toBe(false);
    expect(m.scopeFirst).toBe(0);
    expect(m.scopeNames.length).toBeGreaterThan(0);
    expect(m.data[0]).toBeGreaterThan(0);
  });

  it('guesses lines far past the tokenized ones, then sends the real tokens', async () => {
    const n = GUESS_GAP + 500;
    const { s, out, run } = session(Array.from({ length: n }, (_, i) => `v${i} = ${i}`).join('\n'));
    await run();
    out.length = 0;
    s.handle({ type: 'edit', version: 1, from: 0, removed: 1, lines: ['"""'] });
    s.handle({ type: 'want', version: 1, from: n - 100, to: n });
    while (s.step(FOREVER));
    expect(out.map((m) => m.type === 'tokens' && m.provisional)).toEqual([true, false]);
  });

  it('reports a missing grammar', async () => {
    const out: FromWorker[] = [];
    const s = new TextMateSession((m) => out.push(m), loadOnig, () => {});
    s.handle({ type: 'init', scopeName: 'source.nope', grammars: {}, wasm: '', text: '' });
    for (let i = 0; i < 50 && out.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(out[0]?.type).toBe('error');
  });
});

/** A worker running a session in this thread; messages are delivered by `flush`. */
class LoopbackWorker implements WorkerLike {
  private _listener: ((e: { data: FromWorker }) => void) | null = null;
  sent: ToWorker[] = [];
  terminated = false;
  private _out: FromWorker[] = [];
  readonly session = new TextMateSession((m) => this._out.push(m), loadOnig, () => {});
  postMessage(msg: ToWorker): void {
    this.sent.push(msg);
    this.session.handle(msg);
  }
  addEventListener(_type: 'message', listener: (e: { data: FromWorker }) => void): void {
    this._listener = listener;
  }
  removeEventListener(): void {
    this._listener = null;
  }
  terminate(): void {
    this.terminated = true;
  }
  async flush(): Promise<void> {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    while (this.session.step(FOREVER));
    const out = this._out.splice(0);
    for (const m of out) this._listener?.({ data: m });
  }
}

const theme: SyntaxTheme = {
  keyword: { color: '#ff0000' },
  'keyword.operator': { color: '#999999' },
  storage: { color: '#00ff00' },
  string: { color: '#0000ff' },
  'entity.name.function': { color: '#123456' },
};

class FakeView {
  frames = 0;
  visibleLines = { from: 0, to: 40 };
  scheduler = { requestIdle: () => {} };
  constructor(public state: EditorState) {}
  requestFrame(): void {
    this.frames++;
  }
}

function colors(state: EditorState, w: TokenWindow): [string, string][] {
  return w.set
    .toArray()
    .filter((r) => styles.fg[r.value] !== 0x999999ff)
    .map((r) => [state.sliceDoc(r.from, r.to), `#${styles.fg[r.value]!.toString(16).padStart(8, '0').slice(0, 6)}`]);
}

async function mount(doc: string) {
  const worker = new LoopbackWorker();
  const state = EditorState.create({ doc, extensions: [textmate({ scopeName: 'source.python', grammar: python, createWorker: () => worker }), syntaxTheme.of(theme)] });
  const view = new FakeView(state);
  const plugin = state.facet(viewPlugin)[0]!.create(view as unknown as EditorView) as unknown as { window: TokenWindow; update(u: ViewUpdate): void; destroy(): void };
  await worker.flush();
  return {
    worker,
    view,
    plugin,
    async dispatch(spec: Parameters<EditorState['update']>[0]) {
      const tr = view.state.update(spec);
      view.state = tr.state;
      plugin.update({ view, state: tr.state, startState: tr.startState, transactions: [tr], docChanged: tr.docChanged, viewportChanged: false } as unknown as ViewUpdate);
    },
  };
}
describe('textmate()', () => {


  it('colors the document from the worker tokens', async () => {
    const { view, plugin } = await mount('def f():\n    return "s"');
    expect(view.frames).toBe(1);
    expect(colors(view.state, plugin.window)).toEqual([
      ['def', '#00ff00'],
      ['f', '#123456'],
      ['return', '#ff0000'],
      ['"s"', '#0000ff'],
    ]);
  });

  it('sends edits as whole lines and keeps mapped colors until new tokens arrive', async () => {
    const { worker, view, plugin, dispatch } = await mount('a = 1\nb = "x"\nc = 2');
    worker.sent.length = 0;
    // Two changes on line 1 (one edit) and one on line 2, in one transaction; sent last first.
    await dispatch({ changes: [{ from: 6, insert: 'bb' }, { from: 10, to: 13, insert: '"yy"' }, { from: 14, insert: 'def g(): pass\n' }] });
    expect(view.state.doc.toString()).toBe('a = 1\nbbb = "yy"\ndef g(): pass\nc = 2');
    expect(worker.sent).toEqual([
      { type: 'edit', version: 1, from: 2, removed: 1, lines: ['def g(): pass', 'c = 2'] },
      { type: 'edit', version: 1, from: 1, removed: 1, lines: ['bbb = "yy"'] },
      { type: 'want', version: 1, from: 0, to: 4 },
    ]);
    // Mapped: the old string token moved with the edit.
    expect(colors(view.state, plugin.window)).toContainEqual(['"yy"', '#0000ff']);
    await worker.flush();
    expect(colors(view.state, plugin.window)).toEqual([
      ['"yy"', '#0000ff'],
      ['def', '#00ff00'],
      ['g', '#123456'],
      ['pass', '#ff0000'],
    ]);
  });

  it('drops tokens of an older document version', async () => {
    const { worker, view, plugin, dispatch } = await mount('x = 1');
    await dispatch({ changes: { from: 0, insert: '"' } });
    // Tokens for version 1 are queued; a second edit makes them stale.
    worker.session.step(FOREVER);
    await dispatch({ changes: { from: 1, insert: '"' } });
    const before = plugin.window.set;
    await worker.flush();
    // The version-1 tokens were dropped and the version-2 ones applied.
    expect(plugin.window.set).not.toBe(before);
    expect(colors(view.state, plugin.window)).toEqual([['""', '#0000ff']]);
  });

  it('restyles on a theme change and terminates the worker on destroy', async () => {
    const worker = new LoopbackWorker();
    const colorsC = new Compartment();
    const state = EditorState.create({
      doc: 'def f(): pass',
      extensions: [textmate({ scopeName: 'source.python', grammar: python, createWorker: () => worker }), colorsC.of(syntaxTheme.of(theme))],
    });
    const view = new FakeView(state);
    const plugin = state.facet(viewPlugin)[0]!.create(view as unknown as EditorView) as unknown as { window: TokenWindow; update(u: ViewUpdate): void; destroy(): void };
    await worker.flush();
    expect(colors(view.state, plugin.window)).toContainEqual(['def', '#00ff00']);
    const tr = view.state.update({ effects: colorsC.reconfigure(syntaxTheme.of({ storage: { color: '#abcdef' } })) });
    view.state = tr.state;
    plugin.update({ view, state: tr.state, startState: tr.startState, transactions: [tr], docChanged: false, viewportChanged: false } as unknown as ViewUpdate);
    // Rebuilt from the last tokens, without asking the worker.
    expect(colors(view.state, plugin.window)).toEqual([['def', '#abcdef']]);
    plugin.destroy();
    expect(worker.terminated).toBe(true);
  });

});
