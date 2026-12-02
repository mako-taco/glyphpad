import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';
import noColdApiInHot from '../rules/no-cold-api-in-hot.js';
import noHotAlloc from '../rules/no-hot-alloc.js';
import readonlyPluginSurface from '../rules/readonly-plugin-surface.js';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } });
const alloc = { messageId: 'alloc' };

tester.run('no-hot-alloc', noHotAlloc, {
  valid: [
    // Not hot: no tag, not whole-file.
    'function f(xs) { return xs.map((x) => ({ x })); }',
    // Hot but allocation-free.
    '/** @hot */ function f(a, n) { let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s; }',
    // Dev-only paths are exempt, and errors are built in @cold helpers.
    '/** @hot */ function f(i, n) { if (__DEV__) { check({ i, n }); if (i >= n) throw new RangeError(`bad ${i}`); } if (i >= n) return bad(i); return i; }',
    // Allow-list comment with a reason.
    '/** @hot */ function f(n) {\n  // mem-allow: geometric growth, amortized\n  return new Uint32Array(n);\n}',
    // Whole-file mode skips constructors, @cold functions and module scope.
    { code: 'const T = [1, 2]; class A { constructor() { this.x = []; } }', options: [{ wholeFile: true }] },
    { code: '/** @cold */ function setup() { return { a: 1 }; }', options: [{ wholeFile: true }] },
    { code: '/** @cold */ function setup() { return () => ({ a: [1] }); }', options: [{ wholeFile: true }] },
    // Plain template without expressions is a constant.
    '/** @hot */ function f() { return `abc`; }',
  ],
  invalid: [
    // A throw in hot code.
    { code: '/** @hot */ function f(i, n) { if (i >= n) throw new RangeError(`bad ${i}`); return i; }', errors: [{ messageId: 'hotThrow' }] },
    { code: '/** @hot */ function f() { return { a: 1 }; }', errors: [alloc] },
    { code: '/** @hot */ function f() { return [1]; }', errors: [alloc] },
    { code: '/** @hot */ function f(xs) { return xs.map(g); }', errors: [alloc] },
    { code: '/** @hot */ function f(xs) { xs.forEach((x) => x); }', errors: [alloc] },
    { code: '/** @hot */ function f(a) { return g(...a); }', errors: [alloc] },
    { code: '/** @hot */ function f(...a) { return a; }', errors: [alloc] },
    { code: '/** @hot */ function f(o) { return o.m.bind(o); }', errors: [alloc] },
    { code: '/** @hot */ function f(n) { return "n" + n; }', errors: [alloc] },
    { code: '/** @hot */ function f(n) { return `n${n}`; }', errors: [alloc] },
    { code: '/** @hot */ function f(s) { for (const c of s) g(c); }', errors: [alloc] },
    { code: '/** @hot */ function f(n) { return new Uint8Array(n); }', errors: [alloc] },
    { code: '/** @hot */ function f(o) { return Object.keys(o); }', errors: [alloc] },
    { code: 'class A { /** @hot */ m(a) { return a.subarray(1); } }', errors: [alloc] },
    { code: 'export const f = /** @hot */ (a) => [a];', errors: [alloc] },
    { code: 'function f() { return { a: 1 }; }', options: [{ wholeFile: true }], errors: [alloc] },
    { code: '/** @cold */ function s() { /** @hot */ const f = () => ({}); return f; }', options: [{ wholeFile: true }], errors: [alloc] },
  ],
});

tester.run('no-cold-api-in-hot', noColdApiInHot, {
  valid: [
    'function f(doc, p) { return doc.lineAt(p); }',
    '/** @hot */ function f(doc, p) { return doc.lineNumberAt(p); }',
  ],
  invalid: [
    { code: '/** @hot */ function f(doc, p) { return doc.lineAt(p).from; }', errors: [{ messageId: 'cold' }] },
    { code: '/** @hot */ function f(v) { return v.selectionToJSON(); }', errors: [{ messageId: 'cold' }] },
    { code: '/** @hot */ function f(s) { return s.ranges.length; }', errors: [{ messageId: 'cold' }] },
    { code: '/** @hot */ function f(s) { return Decoration.mark(s); }', errors: [{ messageId: 'cold' }] },
  ],
});

tester.run('readonly-plugin-surface', readonlyPluginSurface, {
  valid: [
    'interface Internal { x: number; xs: number[] }',
    '/** @pluginSurface */ interface A { readonly x: number; readonly xs: readonly number[]; readonly ys: ReadonlyArray<number>; get(i: number): number; }',
    '/** @borrowed */ export interface B { readonly v: ReadonlyUint32Array; readonly cb: (r: Readonly<{ a: number }>) => void }',
  ],
  invalid: [
    { code: '/** @pluginSurface */ interface A { x: number }', errors: [{ messageId: 'property' }] },
    { code: '/** @pluginSurface */ interface A { readonly xs: number[] }', errors: [{ messageId: 'arrayType' }] },
    { code: '/** @borrowed */ export interface A { readonly v: Uint32Array }', errors: [{ messageId: 'reference' }] },
    { code: '/** @pluginSurface */ interface A { [k: string]: number }', errors: [{ messageId: 'index' }] },
    { code: '/** @pluginSurface */ type A = { readonly f: (xs: Float32Array) => void }', errors: [{ messageId: 'reference' }] },
    { code: '/** @pluginSurface */ interface A { anchors(): Uint32Array }', errors: [{ messageId: 'reference' }] },
  ],
});
