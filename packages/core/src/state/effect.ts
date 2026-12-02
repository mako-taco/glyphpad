import type { ChangeSet } from './change-set.js';
import type { Extension } from './extension.js';

// Annotations and effects (plan §4.2, §8.1). Kept free of state imports so the extension system
// can define effect types at module load.

export class AnnotationType<T> {
  private constructor(readonly name: string) {}
  static define<T>(name = 'annotation'): AnnotationType<T> {
    return new AnnotationType<T>(name);
  }
  of(value: T): Annotation<T> {
    return new Annotation(this, value);
  }
}

export class Annotation<T> {
  constructor(
    readonly type: AnnotationType<T>,
    readonly value: T,
  ) {}
}

export class StateEffectType<T> {
  private constructor(
    readonly name: string,
    private readonly _map: ((value: T, changes: ChangeSet) => T | undefined) | undefined,
  ) {}
  static define<T>(spec: { name?: string; map?: (value: T, changes: ChangeSet) => T | undefined } = {}): StateEffectType<T> {
    return new StateEffectType<T>(spec.name ?? 'effect', spec.map);
  }
  of(value: T): StateEffect<T> {
    return new StateEffect(this, value);
  }
  /** @internal */
  mapValue(value: T, changes: ChangeSet): T | undefined {
    return this._map ? this._map(value, changes) : value;
  }
}

export class StateEffect<T> {
  /** Replaces the whole configuration (compartment contents are kept). */
  static readonly reconfigure: StateEffectType<Extension> = StateEffectType.define<Extension>({ name: 'reconfigure' });
  /** Appends extensions to the configuration. */
  static readonly appendConfig: StateEffectType<Extension> = StateEffectType.define<Extension>({ name: 'appendConfig' });

  constructor(
    readonly type: StateEffectType<T>,
    readonly value: T,
  ) {}
  is<U>(type: StateEffectType<U>): this is StateEffect<U> {
    return (this.type as unknown) === type;
  }
  /** Maps the effect through changes; undefined when the effect no longer applies. */
  map(changes: ChangeSet): StateEffect<T> | undefined {
    const v = this.type.mapValue(this.value, changes);
    return v === undefined ? undefined : v === this.value ? this : new StateEffect(this.type, v);
  }
}
