import { describe, expect, it } from 'vitest';
import { Interner, STYLE_BOLD, STYLE_ITALIC, ScopeTable, StyleTable, parseColor } from '../src/index.js';

describe('interning tables', () => {
  it('interns strings to dense ids', () => {
    const i = new Interner();
    expect(i.intern('keyword')).toBe(0);
    expect(i.intern('string')).toBe(1);
    expect(i.intern('keyword')).toBe(0);
    expect(i.lookup('comment')).toBe(-1);
    expect(i.name(1)).toBe('string');
    expect(i.size).toBe(2);
  });

  it('dedupes styles into struct-of-arrays columns', () => {
    const t = new StyleTable();
    const a = t.intern({ color: '#e5c07b', fontStyle: 'italic' });
    const b = t.intern({ color: '#E5C07B', fontStyle: 'italic' });
    const c = t.intern({ color: '#fff', fontWeight: 'bold', background: '#00000080' });
    expect(a).toBe(1);
    expect(b).toBe(a);
    expect(t.fg[a]).toBe(0xe5c07bff);
    expect(t.flags[a]).toBe(STYLE_ITALIC);
    expect(t.flags[c]).toBe(STYLE_BOLD);
    expect(t.bg[c]).toBe(0x00000080);
    expect(t.intern({})).toBe(0);
    for (let k = 0; k < 200; k++) t.intern({ color: `#0000${k.toString(16).padStart(2, '0')}` });
    expect(t.size).toBe(203);
  });

  it('maps scopes to styles through one theme table', () => {
    const s = new ScopeTable();
    const kw = s.intern('keyword');
    s.setStyle('keyword', 7);
    expect(s.styleOf(kw)).toBe(7);
    expect(s.styleOf(s.intern('comment'))).toBe(0);
  });

  it('parses colors', () => {
    expect(parseColor('#abc')).toBe(0xaabbccff);
    expect(parseColor('#abcd')).toBe(0xaabbccdd);
    expect(() => parseColor('red')).toThrow();
  });
});
