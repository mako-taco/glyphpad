import { StateEffectType } from './effect.js';
import type { EditorState, Transaction } from './transaction.js';

// Extension model (plan §8.1): facets, state fields, compartments and precedence. Facets and
// fields get a global numeric id, so `state.facet(f)` / `state.field(f)` index an Int32Array of
// slot addresses instead of hashing.

let nextId = 0;

/** A dependency of a computed facet value. */
// oxlint-disable-next-line typescript/no-explicit-any -- facets and fields are invariant in their types
export type Slot = Facet<any, any> | StateField<any> | 'doc' | 'selection';

export interface FacetConfig<Input, Output> {
  /** Combines the inputs, in precedence order. Default: the input array itself. */
  readonly combine?: (values: readonly Input[]) => Output;
  /** Output equality, used to keep dependants stable. Default: `===`, or element-wise `===` without `combine`. */
  readonly compare?: (a: Output, b: Output) => boolean;
  /** Static facets only accept `of` values, never computed ones. */
  readonly static?: boolean;
  readonly name?: string;
}

const PROVIDE_STATIC = 0;
const PROVIDE_SINGLE = 1;
const PROVIDE_MULTI = 2;
const NO_DEPS: readonly Slot[] = [];

export class Facet<Input, Output = readonly Input[]> {
  /** @internal */
  readonly id = nextId++;
  private _default: Output | undefined = undefined;
  private _hasDefault = false;

  private constructor(
    /** @internal */ readonly combine: (values: readonly Input[]) => Output,
    /** @internal */ readonly compare: (a: Output, b: Output) => boolean,
    readonly isStatic: boolean,
    readonly name: string,
  ) {}

  static define<Input, Output = readonly Input[]>(config: FacetConfig<Input, Output> = {}): Facet<Input, Output> {
    const combine = config.combine ?? ((v: readonly Input[]) => v as unknown as Output);
    const compare = config.compare ?? (config.combine ? Object.is : (sameArray as unknown as (a: Output, b: Output) => boolean));
    return new Facet(combine, compare, !!config.static, config.name ?? 'facet');
  }

  /** The output when nothing provides the facet. */
  get default(): Output {
    if (!this._hasDefault) {
      this._default = this.combine([]);
      this._hasDefault = true;
    }
    return this._default!;
  }

  of(value: Input): Extension {
    return new FacetProvider(this, PROVIDE_STATIC, NO_DEPS, value, null);
  }

  /** An input computed from state; recomputed only when a dependency changes. */
  compute(deps: readonly Slot[], get: (state: EditorState) => Input): Extension {
    if (this.isStatic) throw new Error(`facet ${this.name} is static and can't be computed`);
    return new FacetProvider(this, PROVIDE_SINGLE, deps, undefined, get);
  }

  /** Zero or more inputs computed from state. */
  computeN(deps: readonly Slot[], get: (state: EditorState) => readonly Input[]): Extension {
    if (this.isStatic) throw new Error(`facet ${this.name} is static and can't be computed`);
    return new FacetProvider(this, PROVIDE_MULTI, deps, undefined, get);
  }

  /** An input derived from a field's value. */
  from<T>(field: StateField<T>, get: (value: T) => Input = (v) => v as unknown as Input): Extension {
    return this.compute([field], (state) => get(state.field(field)));
  }
}

function sameArray(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** @internal */
export class FacetProvider {
  constructor(
    // oxlint-disable-next-line typescript/no-explicit-any -- erased: one class for every facet type
    readonly facet: Facet<any, any>,
    readonly kind: number,
    readonly deps: readonly Slot[],
    readonly value: unknown,
    readonly get: ((state: EditorState) => unknown) | null,
  ) {}
}

export interface StateFieldConfig<Value> {
  readonly create: (state: EditorState) => Value;
  /** Must return the same value when nothing changed: dependants recompute on identity change. */
  readonly update: (value: Value, tr: Transaction) => Value;
  readonly compare?: (a: Value, b: Value) => boolean;
  /** Extensions that come with the field, e.g. `someFacet.from(field)`. */
  readonly provide?: (field: StateField<Value>) => Extension;
  readonly name?: string;
}

export class StateField<Value> {
  /** @internal */
  readonly id = nextId++;

  private constructor(
    /** @internal */ readonly create: (state: EditorState) => Value,
    /** @internal */ readonly update: (value: Value, tr: Transaction) => Value,
    /** @internal */ readonly compare: (a: Value, b: Value) => boolean,
    /** @internal */ readonly provide: ((field: StateField<Value>) => Extension) | undefined,
    readonly name: string,
  ) {}

  static define<Value>(config: StateFieldConfig<Value>): StateField<Value> {
    return new StateField(config.create, config.update, config.compare ?? Object.is, config.provide, config.name ?? 'field');
  }

  /** The field with a different initial value. */
  init(create: (state: EditorState) => Value): Extension {
    return new FieldInit(this, create);
  }
}

/** @internal */
export class FieldInit<Value> {
  constructor(
    readonly field: StateField<Value>,
    readonly create: (state: EditorState) => Value,
  ) {}
}

export interface CompartmentReconfiguration {
  readonly compartment: Compartment;
  readonly extension: Extension;
}

/** @internal */
export const compartmentEffect = StateEffectType.define<CompartmentReconfiguration>({ name: 'reconfigureCompartment' });

/** A configurable part of the configuration: `of(ext)` to include, `reconfigure(ext)` to replace. */
export class Compartment {
  of(ext: Extension): Extension {
    return new CompartmentInstance(this, ext);
  }
  reconfigure(ext: Extension) {
    return compartmentEffect.of({ compartment: this, extension: ext });
  }
  /** The compartment's current content, or undefined when it isn't in the configuration. */
  get(state: EditorState): Extension | undefined {
    return state.config.compartments.get(this);
  }
}

/** @internal */
export class CompartmentInstance {
  constructor(
    readonly compartment: Compartment,
    readonly inner: Extension,
  ) {}
}

/** @internal */
export class PrecExtension {
  constructor(
    readonly inner: Extension,
    readonly prec: number,
  ) {}
}

const PREC_DEFAULT = 2;

/** Precedence buckets; within a bucket, earlier extensions come first (plan §8.1). */
export const Prec = {
  highest: (ext: Extension): Extension => new PrecExtension(ext, 0),
  high: (ext: Extension): Extension => new PrecExtension(ext, 1),
  default: (ext: Extension): Extension => new PrecExtension(ext, 2),
  low: (ext: Extension): Extension => new PrecExtension(ext, 3),
  lowest: (ext: Extension): Extension => new PrecExtension(ext, 4),
};

/** An extension value: anything `of`, `compute`, `init` or `Prec.*` returns, a field, or a nested array. */
export type Extension =
  | FacetProvider
  // oxlint-disable-next-line typescript/no-explicit-any -- fields are invariant in their value type
  | StateField<any>
  // oxlint-disable-next-line typescript/no-explicit-any -- fields are invariant in their value type
  | FieldInit<any>
  | CompartmentInstance
  | PrecExtension
  | { readonly extension: Extension }
  | readonly Extension[];

// Slot kinds in a configuration.
const SLOT_FIELD = 0;
const SLOT_FACET = 1;

/** @internal */
export interface DynamicSlot {
  readonly kind: number;
  // oxlint-disable-next-line typescript/no-explicit-any -- erased per slot
  readonly field: StateField<any> | null;
  readonly create: ((state: EditorState) => unknown) | null;
  readonly facet: Facet<unknown, unknown> | null;
  readonly providers: readonly FacetProvider[];
}

// Slot address encoding: -1 absent, >= 0 dynamic slot, <= -2 static value at -(addr + 2).
const ABSENT = -1;

/** Resolved configuration: shared by every state until a reconfiguration. */
export class Configuration {
  private constructor(
    readonly base: Extension,
    readonly compartments: ReadonlyMap<Compartment, Extension>,
    /** @internal */ readonly slots: readonly DynamicSlot[],
    /** @internal */ readonly addr: Int32Array,
    /** @internal */ readonly staticValues: readonly unknown[],
  ) {}

  /** @internal Address of a facet or field by id. */
  addrOf(id: number): number {
    return id < this.addr.length ? this.addr[id]! : ABSENT;
  }

  /** @internal */
  static resolve(base: Extension, compartments: ReadonlyMap<Compartment, Extension>, old: EditorState | null): Configuration {
    const newCompartments = new Map<Compartment, Extension>();
    const ordered = flatten(base, compartments, newCompartments);
    const addr = new Int32Array(nextId).fill(ABSENT);
    const slots: DynamicSlot[] = [];
    const staticValues: unknown[] = [];
    // oxlint-disable-next-line typescript/no-explicit-any -- erased per facet
    const byFacet = new Map<Facet<any, any>, FacetProvider[]>();
    // oxlint-disable-next-line typescript/no-explicit-any -- erased per field
    const fieldSeen = new Set<StateField<any>>();

    for (const ext of ordered) {
      if (ext instanceof FacetProvider) {
        let list = byFacet.get(ext.facet);
        if (!list) byFacet.set(ext.facet, (list = []));
        list.push(ext);
      } else {
        const field = ext instanceof FieldInit ? ext.field : ext;
        if (fieldSeen.has(field)) throw new Error(`state field ${field.name} is included more than once`);
        fieldSeen.add(field);
        addr[field.id] = slots.length;
        slots.push({ kind: SLOT_FIELD, field, create: ext instanceof FieldInit ? ext.create : field.create, facet: null, providers: [] });
      }
    }
    for (const [facet, providers] of byFacet) {
      if (providers.every((p) => p.kind === PROVIDE_STATIC)) {
        let value = facet.combine(providers.map((p) => p.value));
        if (old) {
          const prev = old.config.addrOf(facet.id);
          if (prev !== ABSENT) {
            const prevValue = old.facet(facet);
            if (facet.compare(prevValue, value)) value = prevValue;
          }
        }
        addr[facet.id] = -(staticValues.length + 2);
        staticValues.push(value);
      } else {
        addr[facet.id] = slots.length;
        slots.push({ kind: SLOT_FACET, field: null, create: null, facet, providers });
      }
    }
    return new Configuration(base, newCompartments, slots, addr, staticValues);
  }
}

type FlatExtension = FacetProvider | StateField<unknown> | FieldInit<unknown>;

function flatten(
  ext: Extension,
  compartments: ReadonlyMap<Compartment, Extension>,
  newCompartments: Map<Compartment, Extension>,
): FlatExtension[] {
  const buckets: FlatExtension[][] = [[], [], [], [], []];
  const seen = new Map<object, number>();
  const visit = (e: Extension, prec: number): void => {
    const prior = seen.get(e);
    if (prior !== undefined) {
      if (prior <= prec) return;
      const bucket = buckets[prior]!;
      const at = bucket.indexOf(e as FlatExtension);
      if (at >= 0) bucket.splice(at, 1);
    }
    seen.set(e, prec);
    if (Array.isArray(e)) {
      for (const inner of e as readonly Extension[]) visit(inner, prec);
    } else if (e instanceof PrecExtension) {
      visit(e.inner, e.prec);
    } else if (e instanceof CompartmentInstance) {
      if (newCompartments.has(e.compartment)) throw new RangeError('a compartment is included more than once');
      const content = compartments.get(e.compartment) ?? e.inner;
      newCompartments.set(e.compartment, content);
      visit(content, prec);
    } else if (e instanceof StateField) {
      buckets[prec]!.push(e as StateField<unknown>);
      if (e.provide) visit(e.provide(e), prec);
    } else if (e instanceof FieldInit) {
      buckets[prec]!.push(e as FieldInit<unknown>);
      if (e.field.provide) visit(e.field.provide(e.field), prec);
    } else if (e instanceof FacetProvider) {
      buckets[prec]!.push(e);
    } else if (typeof e === 'object' && e !== null && 'extension' in e) {
      visit(e.extension, prec);
    } else {
      throw new RangeError(
        e instanceof Facet
          ? `a facet (${e.name}) was used as an extension; use facet.of(value)`
          : 'unrecognized extension value; extensions are facet providers, fields, compartments, Prec wrappers or arrays',
      );
    }
  };
  visit(ext, PREC_DEFAULT);
  return buckets.flat();
}

// Status bits per slot in a state.
/** @internal */
export const SLOT_RESOLVED = 1;
/** @internal */
export const SLOT_COMPUTING = 2;
/** @internal */
export const SLOT_CHANGED = 4;

/** @internal Host interface the state exposes to slot computation. */
export interface SlotHost {
  readonly config: Configuration;
  /** @internal */
  _ensure(addr: number): unknown;
  /** @internal */
  _status: Uint8Array;
}

/**
 * @internal Computes slot `addr` of `state`. `tr` is the transaction that produced the state, or
 * null for a created state. Sets SLOT_CHANGED in the status when the value differs from the start
 * state's.
 */
export function computeSlot(state: EditorState & SlotHost, addr: number, tr: Transaction | null): unknown {
  const slot = state.config.slots[addr]!;
  const start = tr ? (tr.startState as EditorState & SlotHost) : null;
  if (slot.kind === SLOT_FIELD) {
    const field = slot.field!;
    const prevAddr = start ? start.config.addrOf(field.id) : ABSENT;
    if (start && prevAddr >= 0) {
      const prev = start._ensure(prevAddr);
      const next = field.update(prev, tr!);
      if (field.compare(prev, next)) return prev;
      state._status[addr]! |= SLOT_CHANGED;
      return next;
    }
    state._status[addr]! |= SLOT_CHANGED;
    return slot.create!(state);
  }

  const facet = slot.facet!;
  const prevAddr = start ? start.config.addrOf(facet.id) : ABSENT;
  const prev: unknown = start && prevAddr !== ABSENT ? start.facet(facet) : undefined;
  if (start && start.config === state.config && !depsChanged(state, slot.providers, tr!)) return prev;
  const inputs: unknown[] = [];
  for (const p of slot.providers) {
    if (p.kind === PROVIDE_STATIC) inputs.push(p.value);
    else if (p.kind === PROVIDE_SINGLE) inputs.push(p.get!(state));
    else for (const v of p.get!(state) as readonly unknown[]) inputs.push(v);
  }
  const value = facet.combine(inputs);
  if (start && prevAddr !== ABSENT && facet.compare(prev, value)) return prev;
  state._status[addr]! |= SLOT_CHANGED;
  return value;
}

function depsChanged(state: EditorState & SlotHost, providers: readonly FacetProvider[], tr: Transaction): boolean {
  for (const p of providers) {
    for (const dep of p.deps) {
      if (dep === 'doc') {
        if (tr.docChanged) return true;
      } else if (dep === 'selection') {
        if (tr.docChanged || tr.selectionSet) return true;
      } else {
        const a = state.config.addrOf(dep.id);
        if (a >= 0) {
          state._ensure(a);
          if (state._status[a]! & SLOT_CHANGED) return true;
        }
      }
    }
  }
  return false;
}
