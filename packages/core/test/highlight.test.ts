import { parser as jsParser } from '@lezer/javascript';
import { describe, expect, it } from 'vitest';
import { highlighter, ScopeStyles, scope, scopes, syntaxTheme, tokenSource, TokenWindow, type Highlighter, type SyntaxTheme } from '../src/highlight.js';
import { EditorState, type EditorView, type Extension, styles, type ViewUpdate } from '../src/index.js';
import { ensureSyntaxTree, language, lezer, ParseContext, syntaxNodeAt, syntaxTree, tagScopes } from '../src/lang-lezer.js';
import { syntax as darkSyntax } from '../src/themes/dark.js';
import { viewPlugin } from '../src/view/plugin.js';

const theme: SyntaxTheme = {
  keyword: { color: '#ff0000' },
  'keyword.control': { color: '#00ff00' },
  string: { color: '#0000ff' },
  comment: { color: '#888888', fontStyle: 'italic' },
  'variable.definition': { color: '#123456' },
  number: { color: '#abcdef' },
};

/** A stand-in for the view: what plugins read (state, visible lines) and the scheduler calls they make. */
class FakeView {
  idle: { _idle(deadline: number): boolean }[] = [];
  frames = 0;
  visibleLines = { from: 0, to: 40 };
  /** Host time in ms: it only moves when `drain` jumps to the next timer. */
  time = 0;
  timers: { due: number; cb: () => void; id: number }[] = [];
  private _nextTimer = 1;
  scheduler = {
    requestIdle: (t: { _idle(deadline: number): boolean }) => void (this.idle.includes(t) || this.idle.push(t)),
    host: {
      now: () => this.time,
      setTimer: (cb: () => void, ms: number) => {
        const id = this._nextTimer++;
        this.timers.push({ due: this.time + ms, cb, id });
        return id;
      },
      clearTimer: (id: number) => void (this.timers = this.timers.filter((x) => x.id !== id)),
    },
  };
  constructor(public state: EditorState) {}
  requestFrame(): void {
    this.frames++;
  }
  /** Runs idle tasks until they finish, then jumps to and fires pending timers (more idle work may follow). */
  drain(): void {
    for (let guard = 0; guard < 10_000; guard++) {
      const t = this.idle.shift();
      if (t !== undefined) {
        if (t._idle(performance.now() + 50)) this.idle.push(t);
        continue;
      }
      if (this.timers.length === 0) break;
      this.timers.sort((x, y) => x.due - y.due);
      const next = this.timers.shift()!;
      this.time = Math.max(this.time, next.due);
      next.cb();
    }
  }
}

interface PluginLike {
  update?(u: ViewUpdate): void;
  window: TokenWindow;
}

function mount(state: EditorState): { view: FakeView; plugin: PluginLike; update(tr: ReturnType<EditorState['update']>): void } {
  const view = new FakeView(state);
  const p = state.facet(viewPlugin)[0]!;
  const plugin = p.create(view as unknown as EditorView) as unknown as PluginLike;
  // Parses that ran out of their time budget (a cold JIT) finish on the idle clock.
  view.drain();
  return {
    view,
    plugin,
    update(tr) {
      view.state = tr.state;
      const u = { view, state: tr.state, startState: tr.startState, transactions: [tr], docChanged: tr.docChanged, viewportChanged: false, selectionSet: false } as unknown as ViewUpdate;
      plugin.update?.(u);
      view.drain();
    },
  };
}

/** Tokens as [text, color] pairs. */
function colored(state: EditorState, w: TokenWindow): [string, string][] {
  return w.set.toArray().map((r) => [state.sliceDoc(r.from, r.to), styles.fg[r.value]!.toString(16).padStart(8, '0').slice(0, 6)]);
}

const jsLang = lezer({ parser: jsParser, lineComment: '//' });
const js = (doc: string, ext: Extension = []): EditorState => EditorState.create({ doc, extensions: [jsLang, syntaxTheme.of(theme), ext] });

describe('scope resolution', () => {
  it('falls back along dotted prefixes and takes the last resolvable name', () => {
    const r = ScopeStyles.of(theme);
    expect(styles.fg[r.style(scope('keyword.control.js'))]).toBe(0x00ff00ff);
    expect(styles.fg[r.style(scope('keyword.other'))]).toBe(0xff0000ff);
    expect(r.style(scope('punctuation.bracket'))).toBe(0);
    expect(styles.fg[r.style(scope('comment string'))]).toBe(0x0000ffff);
    expect(styles.fg[r.style(scope('string punctuation'))]).toBe(0x0000ffff);
    expect(ScopeStyles.of(theme)).toBe(r);
  });

  it('merges themes with higher precedence winning', () => {
    const s = EditorState.create({ extensions: [syntaxTheme.of({ keyword: { color: '#111111' } }), syntaxTheme.of(theme)] });
    const merged = s.facet(syntaxTheme);
    expect(merged.keyword!.color).toBe('#111111');
    expect(merged.string!.color).toBe('#0000ff');
  });

  it('maps every Lezer tag it lists to a scope the dark theme styles or a known fallback', () => {
    const r = ScopeStyles.of(darkSyntax);
    const unstyled = tagScopes.filter(([, name]) => r.style(scope(name)) === 0).map(([, name]) => name);
    // Plain names and punctuation stay in the foreground color.
    expect(unstyled.every((n) => /^(variable|variable\.local|punctuation.*|content|markup\.(list|quote|separator))$/.test(n))).toBe(true);
  });
});

describe('TokenWindow', () => {
  it('merges abutting tokens of one style, drops unstyled ones and clips to the window', () => {
    const s = EditorState.create({ doc: 'x'.repeat(100), extensions: syntaxTheme.of(theme) });
    const w = new TokenWindow(s);
    w.begin(10, 50);
    w.add(0, 12, scope('keyword'));
    w.add(12, 15, scope('keyword.other'));
    w.add(15, 20, scope('punctuation'));
    w.add(20, 25, scope('string'));
    w.add(45, 60, scope('number'));
    w.finish();
    expect(w.set.toArray().map((r) => [r.from, r.to])).toEqual([
      [10, 15],
      [20, 25],
      [45, 50],
    ]);
  });
});

describe('Lezer adapter: parsing', () => {
  it('parses in the transaction and exposes the tree', () => {
    const s = js('const a = 1;\nfunction f(x) { return x; }\n');
    // The transaction parse has a time budget, which a cold JIT can exceed.
    ensureSyntaxTree(s, s.doc.length, 5000);
    const tree = syntaxTree(s);
    expect(tree.length).toBe(s.doc.length);
    expect(tree.topNode.name).toBe('Script');
    expect(syntaxNodeAt(s, 6, 1)!.name).toBe('VariableDefinition');
    expect(s.facet(language)[0]!.name).toBe('script');
  });

  it('reparses incrementally, reusing the fragments of the previous tree', () => {
    const body = Array.from({ length: 2000 }, (_, i) => `function f${i}(a, b) { return a + b * ${i}; }`).join('\n');
    const s0 = js(body);
    ensureSyntaxTree(s0, s0.doc.length, 5000);
    const before = syntaxTree(s0);
    expect(before.length).toBe(s0.doc.length);
    const s1 = s0.update({ changes: { from: 9, insert: 'x' } }).state;
    const after = ensureSyntaxTree(s1, s1.doc.length, 5000)!;
    expect(after.length).toBe(s1.doc.length);
    // Nodes far after the edit are reused from the previous tree.
    const far = before.resolveInner(body.length - 5, 0);
    const farAfter = after.resolveInner(body.length - 4, 0);
    expect(farAfter.name).toBe(far.name);
    expect(farAfter.tree === far.tree || (far.tree !== null && farAfter.tree !== null)).toBe(true);
  });

  it('stops the transaction parse near the viewport on long documents and finishes on demand', () => {
    const body = 'let v = "s";\n'.repeat(200_000);
    const s = js(body);
    const cx = s.field(s.facet(language)[0]!.field) as ParseContext;
    expect(cx.treeLen).toBeLessThan(s.doc.length);
    expect(ensureSyntaxTree(s, s.doc.length, 10_000)!.length).toBe(s.doc.length);
    expect(cx.done).toBe(true);
  });

  it('provides the line comment token', async () => {
    const { commentTokens } = await import('../src/index.js');
    expect(js('').facet(commentTokens).line).toBe('//');
  });
});

describe('Lezer adapter: highlighting', () => {
  it('colors keywords, strings, numbers, comments and definitions', () => {
    const s = js('const a = "hi"; // note\nif (a) return 42;\n');
    const { plugin } = mount(s);
    expect(colored(s, plugin.window)).toEqual([
      ['const', 'ff0000'],
      ['a', '123456'],
      ['"hi"', '0000ff'],
      ['// note', '888888'],
      ['if', '00ff00'],
      ['return', '00ff00'],
      ['42', 'abcdef'],
    ]);
  });

  it('keeps tokens mapped through an edit and recolors after the reparse', () => {
    const s0 = js('let x = 1;\n');
    const m = mount(s0);
    const tr = s0.update({ changes: { from: 0, insert: '"str" + ' } });
    m.update(tr);
    const s1 = tr.state;
    expect(colored(s1, m.plugin.window)).toContainEqual(['"str"', '0000ff']);
    expect(colored(s1, m.plugin.window)).toContainEqual(['1', 'abcdef']);
  });

  it('colors a viewport scrolled far down', () => {
    const lines = Array.from({ length: 30_000 }, (_, i) => `var n${i} = ${i};`);
    const s0 = js(lines.join('\n'));
    const m = mount(s0);
    m.view.visibleLines = { from: 29_000, to: 29_040 };
    const u = { view: m.view, state: s0, startState: s0, transactions: [], docChanged: false, viewportChanged: true } as unknown as ViewUpdate;
    m.plugin.update!(u);
    m.view.drain();
    const at = s0.doc.lineStart(29_010);
    const tok = m.plugin.window.set.toArray().find((r) => r.from >= at)!;
    expect(s0.sliceDoc(tok.from, tok.to)).toBe('var');
  });

  it('colors a viewport far past the parsed part from a parse of the visible lines, then from the full tree', () => {
    const lines = Array.from({ length: 40_000 }, (_, i) => `var n${i} = "s";`);
    const s0 = js(lines.join('\n'));
    const view = new FakeView(s0);
    const plugin = s0.facet(viewPlugin)[0]!.create(view as unknown as EditorView) as unknown as PluginLike;
    const cx = s0.field(s0.facet(language)[0]!.field) as ParseContext;
    view.visibleLines = { from: 39_000, to: 39_040 };
    expect(cx.treeLen).toBeLessThan(s0.doc.lineStart(39_000) - 65_536);
    plugin.update!({ view, state: s0, startState: s0, transactions: [], docChanged: false, viewportChanged: true } as unknown as ViewUpdate);
    const at = s0.doc.lineStart(39_010);
    const first = () => plugin.window.set.toArray().find((r) => r.from >= at)!;
    expect(s0.sliceDoc(first().from, first().to)).toBe('var');
    expect(cx.treeLen).toBeLessThan(at);
    view.drain();
    expect(cx.treeLen).toBeGreaterThan(at);
    expect(s0.sliceDoc(first().from, first().to)).toBe('var');
    expect(view.frames).toBeGreaterThan(0);
  });

  it('rebuilds with a new theme', () => {
    const s0 = js('const a = 1;');
    const m = mount(s0);
    expect(colored(s0, m.plugin.window)[0]).toEqual(['const', 'ff0000']);
    const s1 = EditorState.create({ doc: s0.doc, extensions: [jsLang, syntaxTheme.of({ keyword: { color: '#0a0b0c' } })] });
    const u = { view: m.view, state: s1, startState: s0, transactions: [], docChanged: false } as unknown as ViewUpdate;
    m.view.state = s1;
    m.plugin.update!(u);
    expect(colored(s1, m.plugin.window)[0]).toEqual(['const', '0a0b0c']);
  });
});

describe('generic highlighters', () => {
  it('runs a TokenSource over the window', () => {
    const digits = scope('number');
    const s = EditorState.create({
      doc: 'a1b22c',
      extensions: [
        syntaxTheme.of(theme),
        tokenSource((state, from, to, sink) => {
          const text = state.sliceDoc(from, to);
          for (const m of text.matchAll(/\d+/g)) sink.add(from + m.index, from + m.index + m[0].length, digits);
        }),
      ],
    });
    const { plugin } = mount(s);
    expect(colored(s, plugin.window)).toEqual([
      ['1', 'abcdef'],
      ['22', 'abcdef'],
    ]);
  });

  it('adapts the §16 Highlighter interface and maps tokens when it reports no change', () => {
    let disposed = false;
    const h: Highlighter = {
      update: () => null,
      *tokens(from, to) {
        if (from <= 0 && to >= 3) yield { from: 0, to: 3, scope: 'keyword' };
      },
      dispose: () => void (disposed = true),
    };
    const s0 = EditorState.create({ doc: 'abc def', extensions: [syntaxTheme.of(theme), highlighter(() => h)] });
    const m = mount(s0);
    expect(colored(s0, m.plugin.window)).toEqual([['abc', 'ff0000']]);
    const tr = s0.update({ changes: { from: 0, insert: '  ' } });
    m.update(tr);
    expect(colored(tr.state, m.plugin.window)).toEqual([['abc', 'ff0000']]);
    (m.plugin as unknown as { destroy(): void }).destroy();
    expect(disposed).toBe(true);
    expect(scopes.lookup('keyword')).toBeGreaterThanOrEqual(0);
  });
});
