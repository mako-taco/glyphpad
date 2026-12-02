// Read-only typed-array and deep-readonly types for plugin-facing values (MEM-5).

export type TypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

/** Members removed from read-only typed arrays: writers, and `buffer`, which would allow writing through a new view. */
type MutatingTypedArrayKeys = 'set' | 'fill' | 'copyWithin' | 'sort' | 'reverse' | 'subarray' | 'buffer';

/**
 * A typed array without `set`, `fill`, `copyWithin`, `sort`, `reverse` or `buffer`, with a readonly index signature.
 * Any mutable typed array of the same kind is assignable to it.
 */
export type ReadonlyTypedArrayOf<T extends TypedArray> = Readonly<Omit<T, MutatingTypedArrayKeys>> & {
  subarray(begin?: number, end?: number): ReadonlyTypedArrayOf<T>;
};

export type ReadonlyInt8Array = ReadonlyTypedArrayOf<Int8Array>;
export type ReadonlyUint8Array = ReadonlyTypedArrayOf<Uint8Array>;
export type ReadonlyUint8ClampedArray = ReadonlyTypedArrayOf<Uint8ClampedArray>;
export type ReadonlyInt16Array = ReadonlyTypedArrayOf<Int16Array>;
export type ReadonlyUint16Array = ReadonlyTypedArrayOf<Uint16Array>;
export type ReadonlyInt32Array = ReadonlyTypedArrayOf<Int32Array>;
export type ReadonlyUint32Array = ReadonlyTypedArrayOf<Uint32Array>;
export type ReadonlyFloat32Array = ReadonlyTypedArrayOf<Float32Array>;
export type ReadonlyFloat64Array = ReadonlyTypedArrayOf<Float64Array>;

type Primitive = string | number | boolean | bigint | symbol | null | undefined;

type IfEquals<X, Y, A, B> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? A : B;

/** Keys of T whose (non-method) property is writable. Methods are excluded: they don't hold data. */
export type WritableKeys<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => unknown
    ? never
    : IfEquals<{ [Q in K]: T[K] }, { -readonly [Q in K]: T[K] }, K, never>;
}[keyof T];

type HasMutator<T> = 'set' extends keyof T ? true : 'push' extends keyof T ? true : 'fill' extends keyof T ? true : false;

/**
 * `true` when T is deeply read-only: no writable property at any depth, no mutable arrays, typed arrays,
 * maps or sets. Methods are allowed; the values they return are covered by their own types.
 */
export type IsDeepReadonly<T> = [T] extends [Primitive]
  ? true
  : [T] extends [(...args: never[]) => unknown]
    ? true
    : [T] extends [ReadonlyArray<infer E>]
      ? [T] extends [unknown[]]
        ? false
        : IsDeepReadonly<E>
      : HasMutator<T> extends true
      ? false
      : [WritableKeys<T>] extends [never]
        ? false extends { [K in keyof T]-?: IsDeepReadonly<T[K]> }[keyof T]
          ? false
          : true
        : false;
