import { parser as jsParser } from '@lezer/javascript';
import { describe, expect, it } from 'vitest';
import { syntaxTheme, type SyntaxTheme, type TokenWindow } from '../src/highlight.js';
import { EditorState, type EditorView, type ViewUpdate } from '../src/index.js';
import { ensureSyntaxTree, lezer, lezerBracketMatch, type LezerFromWorker, type LezerToWorker, type LezerWorkerLike } from '../src/lang-lezer.js';
import { IDLE_PARSE_AHEAD, SKIP_GAP, TYPING_PAUSE_MS } from '../src/lezer/parse.js';
import { LezerSession } from '../src/lezer/session.js';
import { viewPlugin } from '../src/view/plugin.js';

const FOREVER = 1e15;

const theme: SyntaxTheme = {
  keyword: { color: '#ff0000' },
  'keyword.control': { color: '#00ff00' },
  string: { color: '#0000ff' },
  comment: { color: '#888888' },
  'variable.definition': { color: '#123456' },
  number: { color: '#abcdef' },
};

type Tokens = Extract<LezerFromWorker, { type: 'tokens' }>;

/** A session with a settable clock, collecting what it posts. */
function session(): { s: LezerSession; out: Tokens[]; wakes: number[]; clock: { t: number } } {
  const out: Tokens[] = [];
  const wakes: number[] = [];
  const clock = { t: 0 };
  const s = new LezerSession(
    jsParser,
    (m) => {
      if (m.type === 'error') throw new Error(m.message);
      out.push(m);
    },
    (d) => wakes.push(d),
    () => clock.t,
  );
  return { s, out, wakes, clock };
}

/** Token texts with scope names. */
function named(doc: string, m: Tokens, names: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < m.data.length; i += 3) out.push([doc.slice(m.data[i]!, m.data[i + 1]!), names[m.data[i + 2]!]!]);
  return out;
}

describe('LezerSession', () => {
  it('answers a want with tokens, new scope names and bracket pairs', () => {
    const { s, out } = session();
    const doc = 'const a = "(";\nfunction f(x) { return [x]; }\n';
    s.handle({ type: 'init', text: doc });
    s.handle({ type: 'want', version: 0, from: 0, to: doc.length });
    while (s.step(FOREVER));
    expect(out).toHaveLength(1);
    const m = out[0]!;
    expect(m.provisional).toBe(false);
    expect(m.scopeFirst).toBe(0);
    const tokens = named(doc, m, m.scopeNames);
    expect(tokens).toContainEqual(['const', expect.stringMatching(/^keyword/)]);
    expect(tokens).toContainEqual(['"("', expect.stringMatching(/^string/)]);
    expect(tokens).toContainEqual(['return', expect.stringMatching(/^keyword\.control/)]);
    // Pairs for the real brackets; the one in the string is no bracket token.
    const pairs = Array.from(m.brackets);
    const at = (c: string, from = 0): number => doc.indexOf(c, from);
    expect(pairs).toEqual([at('(', 15), at(')', 15), at(')', 15), at('(', 15), at('{'), at('}'), at('['), at(']'), at(']'), at('['), at('}'), at('{')]);
    // A second answer sends only names it hasn't sent.
    s.handle({ type: 'want', version: 0, from: 0, to: doc.length });
    while (s.step(FOREVER));
    expect(out[1]!.scopeNames).toEqual([]);
    expect(out[1]!.scopeFirst).toBe(m.scopeNames.length);
  });

  it('keeps its mirror in step with multi-change edits and reparses incrementally', () => {
    const { s, out } = session();
    const before = 'let a = 1;\nlet b = 2;\nlet c = 3;\n';
    s.handle({ type: 'init', text: before });
    // Two changes, as iterChanges reports them: positions in the old and the new document.
    const state = EditorState.create({ doc: before });
    const tr = state.update({ changes: [{ from: 4, to: 5, insert: 'alpha' }, { from: 26, insert: '"x" + ' }] });
    const ranges: number[] = [];
    const inserted: string[] = [];
    tr.changes.iterChanges((fromA, toA, fromB, toB) => {
      ranges.push(fromA, toA, fromB, toB);
      inserted.push(tr.state.doc.sliceString(fromB, toB));
    });
    s.handle({ type: 'edit', version: 1, ranges, inserted });
    const after = tr.state.doc.toString();
    expect(s.context!.doc.toString()).toBe(after);
    s.handle({ type: 'want', version: 1, from: 0, to: after.length });
    while (s.step(FOREVER));
    const m = out.at(-1)!;
    expect(m.version).toBe(1);
    expect(named(after, m, m.scopeNames)).toContainEqual(['"x"', expect.stringMatching(/^string/)]);
    expect(s.context!.tree.toString()).toBe(jsParser.parse(after).toString());
  });

  it("doesn't answer a want of an older version", () => {
    const { s, out } = session();
    s.handle({ type: 'init', text: 'a;' });
    s.handle({ type: 'want', version: 0, from: 0, to: 2 });
    s.handle({ type: 'edit', version: 1, ranges: [0, 0, 0, 1], inserted: ['b'] });
    while (s.step(FOREVER));
    expect(out).toHaveLength(0);
  });

  it('guesses a range far past the parse, then sends the real tokens', () => {
    const { s, out } = session();
    const line = 'function f(a) { return "s" + a; }\n';
    const doc = line.repeat(Math.ceil((SKIP_GAP * 3) / line.length));
    s.handle({ type: 'init', text: doc });
    const from = doc.length - line.length * 10;
    s.handle({ type: 'want', version: 0, from, to: doc.length });
    // A slice too short to parse that far: the guess goes out first.
    s.step(-1);
    expect(out).toHaveLength(1);
    expect(out[0]!.provisional).toBe(true);
    expect(out[0]!.brackets.length).toBe(0);
    const guess = named(doc, out[0]!, out[0]!.scopeNames);
    expect(guess).toContainEqual(['"s"', expect.stringMatching(/^string/)]);
    while (s.step(FOREVER));
    expect(out).toHaveLength(2);
    expect(out[1]!.provisional).toBe(false);
    expect(out[1]!.brackets.length).toBe(80);
  });

  it('parses ahead of the want only after a pause in typing', () => {
    const { s, wakes, clock } = session();
    const line = 'let x = [1, 2, 3];\n';
    const doc = line.repeat(Math.ceil((IDLE_PARSE_AHEAD * 2) / line.length));
    s.handle({ type: 'init', text: doc });
    s.handle({ type: 'want', version: 0, from: 0, to: 1000 });
    clock.t = 1000;
    s.handle({ type: 'edit', version: 1, ranges: [0, 0, 0, 1], inserted: [' '] });
    s.handle({ type: 'want', version: 1, from: 0, to: 1000 });
    wakes.length = 0;
    while (s.step(FOREVER));
    const cx = s.context!;
    expect(cx.treeLen).toBeGreaterThanOrEqual(1000);
    expect(cx.treeLen).toBeLessThan(IDLE_PARSE_AHEAD);
    expect(wakes).toEqual([TYPING_PAUSE_MS]);
    clock.t += TYPING_PAUSE_MS;
    while (s.step(FOREVER));
    expect(cx.treeLen).toBeGreaterThanOrEqual(1000 + IDLE_PARSE_AHEAD);
    expect(cx.done).toBe(false);
  });
});

/** A worker running a session in this thread; messages are delivered by `flush`. */
class LoopbackWorker implements LezerWorkerLike {
  private _listener: ((e: { data: LezerFromWorker }) => void) | null = null;
  sent: LezerToWorker[] = [];
  terminated = false;
  private _out: LezerFromWorker[] = [];
  readonly session = new LezerSession(jsParser, (m) => this._out.push(m), () => {});
  postMessage(msg: LezerToWorker): void {
    this.sent.push(msg);
    this.session.handle(msg);
  }
  addEventListener(_type: 'message', listener: (e: { data: LezerFromWorker }) => void): void {
    this._listener = listener;
  }
  removeEventListener(): void {
    this._listener = null;
  }
  terminate(): void {
    this.terminated = true;
  }
  flush(): void {
    while (this.session.step(FOREVER));
    const out = this._out.splice(0);
    for (const m of out) this._listener?.({ data: m });
  }
}

class FakeView {
  frames = 0;
  visibleLines = { from: 0, to: 40 };
  scheduler = { requestIdle: () => {} };
  constructor(public state: EditorState) {}
  requestFrame(): void {
    this.frames++;
  }
}

type Plugin = { window: TokenWindow; update(u: ViewUpdate): void; destroy(): void };

function mount(doc: string) {
  const worker = new LoopbackWorker();
  const state = EditorState.create({ doc, extensions: [lezer({ parser: jsParser, worker: () => worker }), syntaxTheme.of(theme)] });
  const view = new FakeView(state);
  const plugin = state.facet(viewPlugin).at(-1)!.create(view as unknown as EditorView) as unknown as Plugin;
  worker.flush();
  return {
    worker,
    view,
    plugin,
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      const tr = view.state.update(spec);
      view.state = tr.state;
      plugin.update({ view, state: tr.state, startState: tr.startState, transactions: [tr], docChanged: tr.docChanged, viewportChanged: false } as unknown as ViewUpdate);
    },
  };
}

/** The window's tokens as [text, color]. */
function colors(state: EditorState, w: TokenWindow): [string, number][] {
  return w.set.toArray().map((r) => [state.sliceDoc(r.from, r.to), r.value]);
}

/** The same document highlighted by the main-thread parser. */
function mainThreadColors(doc: string): [string, number][] {
  const state = EditorState.create({ doc, extensions: [lezer({ parser: jsParser }), syntaxTheme.of(theme)] });
  ensureSyntaxTree(state, doc.length, 5000);
  const view = new FakeView(state) as FakeView & { scheduler: { host: object } };
  view.scheduler = { requestIdle: () => {}, host: { now: () => 0, setTimer: () => 1, clearTimer: () => {} } } as never;
  const plugin = state.facet(viewPlugin).at(-1)!.create(view as unknown as EditorView) as unknown as Plugin;
  return colors(state, plugin.window);
}

describe('lezer({ worker })', () => {
  const doc = '// note\nconst a = "s" + 12;\nfunction f(x) {\n  if (x) return [x];\n}\n';

  it('colors the document like the main-thread parser', () => {
    const { view, plugin } = mount(doc);
    expect(view.frames).toBe(1);
    expect(colors(view.state, plugin.window)).toEqual(mainThreadColors(doc));
  });

  it("doesn't parse in transactions", () => {
    const { view, dispatch } = mount(doc);
    dispatch({ changes: { from: 0, insert: 'let z;\n' } });
    // The state's own tree is parsed only on demand.
    expect(ensureSyntaxTree(view.state, 0, 0)?.length ?? 0).toBe(0);
  });

  it('sends each change with its text, keeps mapped colors, then takes the new tokens', () => {
    const { worker, view, plugin, dispatch } = mount(doc);
    worker.sent.length = 0;
    dispatch({ changes: [{ from: 8, to: 13, insert: 'let' }, { from: 18, insert: '"t" + ' }] });
    const next = view.state.doc.toString();
    expect(worker.sent[0]).toEqual({ type: 'edit', version: 1, ranges: [8, 13, 8, 11, 18, 18, 16, 22], inserted: ['let', '"t" + '] });
    expect(worker.sent[1]).toMatchObject({ type: 'want', version: 1, from: 0 });
    // Mapped: the old string token moved with the edit.
    expect(colors(view.state, plugin.window).find(([t]) => t === '"s"')).toBeDefined();
    worker.flush();
    expect(colors(view.state, plugin.window)).toEqual(mainThreadColors(next));
  });

  it('drops tokens of an older document version', () => {
    const { worker, view, plugin, dispatch } = mount('x;');
    dispatch({ changes: { from: 0, insert: '"' } });
    worker.session.step(FOREVER);
    dispatch({ changes: { from: 1, insert: '"' } });
    worker.flush();
    expect(colors(view.state, plugin.window)).toEqual(mainThreadColors('""x;'));
  });

  it('matches brackets from the worker pairs, and maps them through edits', () => {
    const src = 'f(a, "(", [b]);\n';
    const { worker, view, dispatch } = mount(src);
    const s = view.state;
    expect(lezerBracketMatch(s, 1)).toBe(src.lastIndexOf(')'));
    expect(lezerBracketMatch(s, src.indexOf('['))).toBe(src.indexOf(']'));
    // In a string: no bracket.
    expect(lezerBracketMatch(s, src.indexOf('"(') + 1)).toBe(-2);
    // Typing before the call shifts the pairs; mapped ones still answer when the text agrees.
    dispatch({ changes: { from: 0, insert: 'xx' } });
    const t = view.state;
    expect(lezerBracketMatch(t, 3)).toBe(src.lastIndexOf(')') + 2);
    // Inexact: a bracket the old pairs don't know falls back to the textual scan.
    expect(lezerBracketMatch(t, src.indexOf('"(') + 3)).toBe(null);
    worker.flush();
    expect(lezerBracketMatch(view.state, src.indexOf('"(') + 3)).toBe(-2);
  });

  it('terminates the worker on destroy', () => {
    const { worker, plugin } = mount('x');
    plugin.destroy();
    expect(worker.terminated).toBe(true);
  });
});
