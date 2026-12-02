import { describe, expect, it } from 'vitest';
import type { IsDeepReadonly, ReadonlyFloat32Array, ReadonlyUint32Array, SelectionAccessor } from '../src/index.js';

// Compile-time checks (MEM-5), enforced by `pnpm typecheck`: each constant only type-checks when
// the IsDeepReadonly result matches.

const selectionIsReadonly: IsDeepReadonly<SelectionAccessor> = true;
const readonlyTypedArray: IsDeepReadonly<ReadonlyUint32Array> = true;
const nested: IsDeepReadonly<{ readonly a: { readonly b: readonly number[]; readonly v: ReadonlyFloat32Array } }> = true;

const mutableProp: IsDeepReadonly<{ a: number }> = false;
const mutableArray: IsDeepReadonly<{ readonly a: number[] }> = false;
const rawTypedArray: IsDeepReadonly<{ readonly v: Float32Array }> = false;
const deepMutable: IsDeepReadonly<{ readonly a: { b: number } }> = false;
const map: IsDeepReadonly<{ readonly m: Map<string, number> }> = false;

// @ts-expect-error read-only typed arrays have no writers
((v: ReadonlyUint32Array) => v.fill(0))(Uint32Array.of(1));
// @ts-expect-error read-only index signature
((v: ReadonlyUint32Array) => (v[0] = 1))(Uint32Array.of(1));
// A mutable typed array is assignable to its read-only form.
const assignable: ReadonlyUint32Array = new Uint32Array(1);

describe('readonly plugin-surface types', () => {
  it('compile-time assertions hold', () => {
    expect([selectionIsReadonly, readonlyTypedArray, nested]).toEqual([true, true, true]);
    expect([mutableProp, mutableArray, rawTypedArray, deepMutable, map]).toEqual([false, false, false, false, false]);
    expect(assignable.length).toBe(1);
  });
});
