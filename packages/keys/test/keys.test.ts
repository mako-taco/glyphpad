import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attach, compileWhen, createContext, createDispatcher, createKeymap, formatKey, parseSequence, record, sequenceString,
  type Binding, type DispatchOptions, type Keymap, type Platform, WhenError,
} from '../src/index.js';
import { keymapHooks } from '../src/editor.js';
import { evalWhen, WhenProgram } from '../src/match/vm.js';
import { raw, us } from './helpers.js';

function setup(bindings: Binding[], opts: Partial<DispatchOptions> & { platform?: Platform; dispatch?: 'key' | 'code'; ctx?: Record<string, unknown> } = {}) {
  const km = createKeymap({ bindings, platform: opts.platform ?? 'linux', dispatch: opts.dispatch ?? 'key' });
  const ran: string[] = [];
  const context = createContext(opts.ctx ?? {});
  const d = createDispatcher(km, { context, run: (c) => void ran.push(c), ...opts });
  return { km, d, ran, context };
}

function when(src: string, ctx: Record<string, unknown>): boolean {
  const p = new WhenProgram();
  const code: number[] = [];
  compileWhen(src, p, code);
  p.code = Int32Array.from(code);
  return evalWhen(p, 0, code.length, createContext(ctx));
}

describe('key syntax', () => {
  it('parses chords, sequences, aliases and mod per platform', () => {
    expect(sequenceString(parseSequence('mod+d', 'mac')!, 'mac')).toBe('cmd+d');
    expect(sequenceString(parseSequence('mod+d', 'win')!, 'win')).toBe('ctrl+d');
    expect(sequenceString(parseSequence('Ctrl+K  ctrl+C', 'linux')!, 'linux')).toBe('ctrl+k ctrl+c');
    expect(sequenceString(parseSequence('shift+alt+Down', 'linux')!, 'linux')).toBe('shift+alt+down');
    expect(sequenceString(parseSequence('esc', 'linux')!, 'linux')).toBe('escape');
    expect(sequenceString(parseSequence('option+cmd+arrowup', 'mac')!, 'mac')).toBe('alt+cmd+up');
    expect(sequenceString(parseSequence('ctrl++', 'linux')!, 'linux')).toBe('ctrl+=');
    expect(sequenceString(parseSequence('[KeyZ] [Slash]', 'linux')!, 'linux')).toBe('[KeyZ] [Slash]');
    expect(sequenceString(parseSequence('shift shift', 'linux')!, 'linux')).toBe('shift shift');
    expect(sequenceString(parseSequence('ctrl+shift', 'linux')!, 'linux')).toBe('ctrl+shift');
  });

  it('rejects unknown keys and modifiers', () => {
    expect(parseSequence('ctrl+nope', 'linux')).toBeNull();
    expect(parseSequence('hyper+k', 'linux')).toBeNull();
    expect(parseSequence('ctrl+a+b', 'linux')).toBeNull();
  });

  it('formats for macOS and PCs', () => {
    expect(formatKey('mod+shift+k', 'mac')).toBe('⇧⌘K');
    expect(formatKey('mod+shift+k', 'win')).toBe('Ctrl+Shift+K');
    expect(formatKey('ctrl+alt+up', 'mac')).toBe('⌃⌥↑');
    expect(formatKey('mod+k mod+c', 'linux')).toBe('Ctrl+K Ctrl+C');
    expect(formatKey('meta+escape', 'win')).toBe('Win+Esc');
    expect(formatKey('[Slash]', 'linux')).toBe('/');
    expect(formatKey({ key: { mac: 'cmd+backspace', default: 'ctrl+shift+backspace' }, command: 'x' }, 'mac')).toBe('⌘⌫');
    expect(formatKey({ key: { mac: 'cmd+backspace', default: 'ctrl+shift+backspace' }, command: 'x' }, 'linux')).toBe('Ctrl+Shift+Backspace');
  });
});

describe('when-clauses', () => {
  const ctx = { editorTextFocus: true, readOnly: false, cursorCount: 3, languageId: 'typescript', ext: '.ts', mode: 'normal', modes: ['normal', 'visual'], flags: { a: 1 } };
  it.each([
    ['', true],
    ['editorTextFocus', true],
    ['!readOnly', true],
    ['editorTextFocus && !readOnly', true],
    ['readOnly || editorTextFocus', true],
    ['readOnly || editorTextFocus && readOnly', false],
    ['(readOnly || editorTextFocus) && !readOnly', true],
    ['undeclared', false],
    ['!undeclared', true],
    ['languageId == typescript', true],
    ["languageId == 'typescript'", true],
    ['languageId != typescript', false],
    ['ext == .ts', true],
    ['cursorCount == 3', true],
    ['cursorCount > 2 && cursorCount <= 3', true],
    ['cursorCount < 3', false],
    ['cursorCount >= 4', false],
    ['editorTextFocus == true', true],
    ['readOnly == false', true],
    ['languageId =~ /^type/', true],
    ['languageId =~ /SCRIPT$/i', true],
    ['languageId =~ /^java/', false],
    ['mode in modes', true],
    ['languageId in modes', false],
    ['languageId not in modes', true],
    ['mode in flags', false],
    ['true && !false', true],
  ])('%s → %s', (src, expected) => {
    expect(when(src, ctx)).toBe(expected);
  });

  it('reports syntax errors', () => {
    expect(() => when('a &&', {})).toThrow(WhenError);
    expect(() => when('(a', {})).toThrow(WhenError);
    expect(() => when('a b', {})).toThrow(WhenError);
    expect(() => when('a =~ nope', {})).toThrow(WhenError);
  });
});

describe('matching', () => {
  it('runs the first applicable binding and prevents the event', () => {
    const { d, ran } = setup([{ key: 'ctrl+d', command: 'a' }]);
    const e = us('ctrl+d');
    expect(d.keydown(e)).toBe(true);
    expect(ran).toEqual(['a']);
    expect(e.prevented && e.stopped).toBe(true);
    const typed = us('d');
    expect(d.keydown(typed)).toBe(false);
    expect(typed.prevented).toBe(false);
  });

  it('falls through when-clauses and run() returning false', () => {
    const calls: string[] = [];
    const km = createKeymap({
      platform: 'linux',
      bindings: [
        { key: 'escape', command: 'editor.cancel' },
        { key: 'escape', command: 'search.close', when: 'searchPanelOpen' },
        { key: 'escape', command: 'tooltip.hide', when: 'tooltipVisible', priority: 10 },
      ],
    });
    const context = createContext({ searchPanelOpen: true, tooltipVisible: false });
    const d = createDispatcher(km, { context, run: (c) => (calls.push(c), c !== 'search.close') });
    expect(d.keydown(us('escape'))).toBe(true);
    expect(calls).toEqual(['search.close', 'editor.cancel']);
    calls.length = 0;
    context.set('tooltipVisible', true);
    d.keydown(us('escape'));
    expect(calls).toEqual(['tooltip.hide']);
  });

  it('orders by priority, then layer, then registration', () => {
    const km = createKeymap({ platform: 'linux' });
    const ran: string[] = [];
    const d = createDispatcher(km, { run: (c) => void ran.push(c) });
    km.add([{ key: 'ctrl+k', command: 'user' }], 'user');
    km.add([{ key: 'ctrl+k', command: 'default1' }, { key: 'ctrl+k', command: 'default2' }], 'default');
    d.keydown(us('ctrl+k'));
    km.add([{ key: 'ctrl+k', command: 'ext', priority: 1 }], 'extension');
    d.keydown(us('ctrl+k'));
    const h = km.add([{ key: 'ctrl+k', command: 'default3' }]);
    km.setLayer('user', []);
    d.keydown(us('ctrl+k'));
    km.remove(h);
    km.setLayer('extension', []);
    d.keydown(us('ctrl+k'));
    expect(ran).toEqual(['user', 'ext', 'ext', 'default2']);
  });

  it('unbinds with -command', () => {
    const km = createKeymap({
      platform: 'linux',
      bindings: [
        { key: 'ctrl+d', command: 'editor.selectNextOccurrence' },
        { key: 'ctrl+e', command: 'editor.selectNextOccurrence' },
        { key: 'ctrl+d', command: '-editor.selectNextOccurrence', layer: 'user' },
      ],
    });
    expect(km.lookup('editor.selectNextOccurrence').map((b) => b.key)).toEqual(['ctrl+e']);
    km.add([{ key: '', command: '-editor.selectNextOccurrence' }], 'user');
    expect(km.lookup('editor.selectNextOccurrence')).toEqual([]);
  });

  it('ignores IME composition and honors repeat: false', () => {
    const { d, ran } = setup([{ key: 'ctrl+d', command: 'a' }, { key: 'ctrl+e', command: 'b', repeat: false }]);
    expect(d.keydown(us('ctrl+d', { isComposing: true }))).toBe(false);
    expect(d.keydown(us('ctrl+d', { keyCode: 229 }))).toBe(false);
    expect(d.keydown(us('ctrl+e', { repeat: true }))).toBe(false);
    d.keydown(us('ctrl+d', { repeat: true }));
    expect(ran).toEqual(['a']);
  });

  it('leaves the default alone with preventDefault: false', () => {
    const { d, ran } = setup([{ key: 'ctrl+c', command: 'log', preventDefault: false }]);
    const e = us('ctrl+c');
    expect(d.keydown(e)).toBe(true);
    expect(ran).toEqual(['log']);
    expect(e.prevented).toBe(false);
  });
});

describe('layouts', () => {
  it('matches the produced Latin character (German QWERTZ)', () => {
    const { d, ran } = setup([{ key: 'ctrl+z', command: 'undo' }, { key: 'ctrl+y', command: 'redo' }]);
    d.keydown(raw('z', 'KeyY', 'ctrl'));
    d.keydown(raw('y', 'KeyZ', 'ctrl'));
    expect(ran).toEqual(['undo', 'redo']);
  });

  it('falls back to the US key for non-Latin layouts, dead keys and macOS Option', () => {
    const { d, ran } = setup([{ key: 'ctrl+c', command: 'copy' }, { key: 'alt+c', command: 'altC' }, { key: 'ctrl+e', command: 'e' }], { platform: 'mac' });
    d.keydown(raw('с', 'KeyC', 'ctrl'));
    d.keydown(raw('ç', 'KeyC', 'alt'));
    d.keydown(raw('Dead', 'KeyE', 'ctrl'));
    expect(ran).toEqual(['copy', 'altC', 'e']);
  });

  it('matches shifted symbols as shift + their key', () => {
    const { d, ran } = setup([{ key: 'ctrl+shift+/', command: 'q' }, { key: 'ctrl+shift+7', command: 's' }]);
    d.keydown(us('ctrl+shift+/'));
    d.keydown(us('ctrl+shift+7'));
    expect(ran).toEqual(['q', 's']);
  });

  it('treats AltGr as text input unless a binding names altgr', () => {
    const { d, ran } = setup([{ key: 'ctrl+alt+q', command: 'ctrlAltQ' }, { key: 'altgr+e', command: 'euro' }]);
    expect(d.keydown(raw('@', 'KeyQ', 'altgr'))).toBe(false);
    expect(d.keydown(raw('€', 'KeyE', 'altgr'))).toBe(true);
    expect(d.keydown(raw('q', 'KeyQ', 'ctrl+alt'))).toBe(true);
    expect(ran).toEqual(['euro', 'ctrlAltQ']);
  });

  it('matches [Code] physically, and dispatch: code makes characters physical', () => {
    const phys = setup([{ key: 'ctrl+[KeyZ]', command: 'physZ' }]);
    phys.d.keydown(raw('y', 'KeyZ', 'ctrl'));
    expect(phys.ran).toEqual(['physZ']);
    const code = setup([{ key: 'ctrl+z', command: 'undo' }], { dispatch: 'code' });
    code.d.keydown(raw('z', 'KeyY', 'ctrl'));
    code.d.keydown(raw('y', 'KeyZ', 'ctrl'));
    expect(code.ran).toEqual(['undo']);
  });
});

describe('sequences', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('runs chords, reports pending state and swallows an unmatched second key', () => {
    const pending: string[] = [];
    const { d, ran } = setup([{ key: 'ctrl+k ctrl+c', command: 'comment' }, { key: 'ctrl+k ctrl+u', command: 'uncomment' }], {
      onPending: (p) => void pending.push(p.length ? p.format() : '-'),
    });
    expect(d.keydown(us('ctrl+k'))).toBe(true);
    expect(d.keydown(us('ctrl+c'))).toBe(true);
    const x = us('x');
    d.keydown(us('ctrl+k'));
    expect(d.keydown(x)).toBe(true);
    expect(x.prevented).toBe(true);
    d.keydown(us('ctrl+k'));
    vi.advanceTimersByTime(60_000);
    d.keydown(us('ctrl+u'));
    expect(ran).toEqual(['comment', 'uncomment']);
    expect(pending).toEqual(['ctrl+k', '-', 'ctrl+k', '-', 'ctrl+k', '-']);
  });

  it('replays an unmatched key, cancels on Escape and on reset, and times out chords when asked', () => {
    const { d, ran } = setup([{ key: 'ctrl+k ctrl+c', command: 'comment' }, { key: 'ctrl+x', command: 'cut' }], { onUnmatched: 'replay', chordTimeout: 500 });
    d.keydown(us('ctrl+k'));
    expect(d.keydown(us('ctrl+x'))).toBe(true);
    d.keydown(us('ctrl+k'));
    expect(d.keydown(us('escape'))).toBe(true);
    expect(d.keydown(us('ctrl+c'))).toBe(false);
    d.keydown(us('ctrl+k'));
    d.reset();
    expect(d.keydown(us('ctrl+c'))).toBe(false);
    d.keydown(us('ctrl+k'));
    vi.advanceTimersByTime(600);
    expect(d.keydown(us('ctrl+c'))).toBe(false);
    expect(ran).toEqual(['cut']);
  });

  it('resolves ambiguous prefixes on timeout or by the next key', () => {
    const { d, ran } = setup([{ key: 'g', command: 'g' }, { key: 'g g', command: 'gg' }, { key: 'x', command: 'x' }], { ambiguityTimeout: 1000 });
    d.keydown(us('g'));
    d.keydown(us('g'));
    d.keydown(us('g'));
    vi.advanceTimersByTime(999);
    expect(ran).toEqual(['gg']);
    vi.advanceTimersByTime(1);
    expect(ran).toEqual(['gg', 'g']);
    d.keydown(us('g'));
    d.keydown(us('x'));
    expect(ran).toEqual(['gg', 'g', 'g', 'x']);
  });

  it("doesn't enter a sequence whose bindings don't apply", () => {
    const { d, ran, context } = setup([{ key: 'g g', command: 'top', when: 'vimNormal' }], { ctx: { vimNormal: false } });
    const g = us('g');
    expect(d.keydown(g)).toBe(false);
    expect(g.prevented).toBe(false);
    context.set('vimNormal', true);
    d.keydown(us('g'));
    d.keydown(us('g'));
    expect(ran).toEqual(['top']);
  });

  it('detects modifier taps on keyup', () => {
    const { d, ran } = setup([{ key: 'shift shift', command: 'quickOpen' }]);
    const tap = (gap = 50) => {
      const down = us('shift');
      d.keydown(down);
      d.keyup(raw('Shift', 'ShiftLeft', '', { timeStamp: down.timeStamp + gap }));
    };
    tap();
    tap();
    expect(ran).toEqual(['quickOpen']);
    tap();
    tap(1000);
    expect(ran).toEqual(['quickOpen']);
    d.reset();
    d.keydown(us('shift'));
    d.keydown(us('shift+a'));
    d.keyup(raw('Shift', 'ShiftLeft'));
    expect(d.pending.length).toBe(0);
  });
});

describe('keymap utilities', () => {
  const bindings: Binding[] = [
    { key: 'mod+d', command: 'next', when: 'editorTextFocus' },
    { key: 'mod+e', command: 'next' },
    { key: 'mod+d', command: 'dup' },
    { key: 'mod+k', command: 'shadow' },
    { key: 'mod+k mod+c', command: 'comment' },
    { key: 'mod+x', command: 'a', when: 'x' },
    { key: 'mod+x', command: 'b', when: 'y' },
  ];

  it('looks up bindings by command, memoized, and filtered by context', () => {
    const km = createKeymap({ bindings, platform: 'mac' });
    const all = km.lookup('next');
    expect(all.map((b) => b.key)).toEqual(['cmd+e', 'cmd+d']);
    expect(km.lookup('next')).toBe(all);
    expect(km.lookup('next', createContext({ editorTextFocus: false })).map((b) => b.key)).toEqual(['cmd+e']);
    let changed = 0;
    km.onChange(() => changed++);
    km.add([{ key: 'mod+f', command: 'next' }]);
    expect(changed).toBe(1);
    expect(km.lookup('next')).not.toBe(all);
  });

  it('reports duplicate and prefix conflicts', () => {
    const km = createKeymap({ bindings, platform: 'linux' });
    const c = km.conflicts().map((x) => `${x.kind} ${x.key} ${x.bindings.map((b) => b.command).join(',')}`);
    expect(c).toEqual(['duplicate ctrl+d next,dup', 'prefix ctrl+k shadow,comment']);
  });

  it('explains which bindings a keystroke considers', () => {
    const km = createKeymap({ bindings, platform: 'linux' });
    const ex = km.explain(us('ctrl+d'), createContext({ editorTextFocus: false }));
    expect(ex.map((x) => `${x.binding.command}:${x.result}`)).toEqual(['dup:match', 'next:when']);
    expect(km.explain(us('ctrl+k')).map((x) => `${x.binding.command}:${x.result}`)).toEqual(['comment:prefix', 'shadow:match']);
  });

  it('warns about undeclared context keys in development', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const km = createKeymap({ bindings: [{ key: 'ctrl+d', command: 'x', when: 'editorTextFocs' }], platform: 'linux' });
    createDispatcher(km, { context: createContext({ editorTextFocus: true }), run: () => true });
    expect(warn.mock.calls[0]![0]).toContain('did you mean "editorTextFocus"');
    warn.mockRestore();
  });
});

class FakeTarget {
  readonly listeners = new Map<string, ((e: unknown) => void)[]>();
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  fire(type: string, e: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
}

describe('DOM and editor attachment', () => {
  it('attaches to a target, resets on focus loss and detaches', () => {
    const t = new FakeTarget();
    const ran: string[] = [];
    const km = createKeymap({ platform: 'linux', bindings: [{ key: 'ctrl+k ctrl+c', command: 'c' }, { key: 'ctrl+b', command: 'b' }] });
    const detach = attach(km, t as unknown as EventTarget, { run: (c) => void ran.push(c) });
    t.fire('keydown', us('ctrl+b'));
    t.fire('keydown', us('ctrl+k'));
    t.fire('focusout', {});
    t.fire('keydown', us('ctrl+c'));
    detach();
    t.fire('keydown', us('ctrl+b'));
    expect(ran).toEqual(['b']);
    expect(t.listeners.get('keydown')).toEqual([]);
  });

  it('records the next keystroke as binding syntax', async () => {
    const t = new FakeTarget();
    const km: Keymap = createKeymap({ platform: 'mac' });
    const p = km.record(t as unknown as EventTarget);
    expect(typeof record).toBe('function');
    t.fire('keydown', us('meta'));
    t.fire('keydown', us('meta+shift+k'));
    expect(await p).toBe('shift+cmd+k');
  });

  it('runs commands through view.exec with view.context', () => {
    const km = createKeymap({ platform: 'linux', bindings: [{ key: 'ctrl+d', command: 'editor.selectNextOccurrence', when: 'editorTextFocus' }] });
    const exec = vi.fn<(command: string, args?: unknown) => boolean>(() => true);
    const ctx = createContext({ editorTextFocus: true });
    const view = { context: ctx, exec };
    const hooks = keymapHooks(km);
    expect(hooks.keydown(us('ctrl+d') as unknown as KeyboardEvent, view)).toBe(true);
    ctx.set('editorTextFocus', false);
    expect(hooks.keydown(us('ctrl+d') as unknown as KeyboardEvent, view)).toBe(false);
    expect(exec).toHaveBeenCalledWith('editor.selectNextOccurrence', undefined);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
