import { TextBuffer } from '../text/piece-tree.js';
import { ChangeSet, type ChangeSpec } from './change-set.js';
import { SelectionSet } from './selection.js';

// Transactions and the immutable editor state (plan §4.2). M1 scope: document, selection,
// annotations and effects. Facets, state fields, compartments and history build on this.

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

export interface TransactionSpec {
  readonly changes?: ChangeSpec | readonly ChangeSpec[] | ChangeSet;
  /** Selection after the transaction, in new-document coordinates. Defaults to the mapped selection. */
  readonly selection?: SelectionSet | { readonly anchor: number; readonly head?: number };
  // eslint-disable-next-line typescript/no-explicit-any -- effect types are invariant in T
  readonly effects?: StateEffect<any> | readonly StateEffect<any>[];
  readonly annotations?: Annotation<unknown> | readonly Annotation<unknown>[];
  /** Shorthand for the `Transaction.userEvent` annotation, e.g. 'input.type' or 'delete.backward'. */
  readonly userEvent?: string;
  readonly scrollIntoView?: boolean;
}

export class Transaction {
  /** userEvent annotation: 'input.type', 'delete.backward', 'paste', 'select.pointer', 'command.<id>', … */
  static readonly userEvent = AnnotationType.define<string>('userEvent');
  /** Forces an undo-group boundary (plan §4.4). */
  static readonly isolateHistory = AnnotationType.define<boolean>('isolateHistory');

  private _state: EditorState | null = null;

  /** @internal */
  constructor(
    readonly startState: EditorState,
    readonly changes: ChangeSet,
    readonly selection: SelectionSet,
    readonly effects: readonly StateEffect<unknown>[],
    readonly annotations: readonly Annotation<unknown>[],
    readonly scrollIntoView: boolean,
    readonly selectionSet: boolean,
  ) {}

  get docChanged(): boolean {
    return !this.changes.empty;
  }

  /** The new document. */
  get newDoc(): TextBuffer {
    return this.state.doc;
  }

  /** The state after this transaction (computed once). */
  get state(): EditorState {
    if (!this._state) {
      const doc = this.changes.empty ? this.startState.doc : this.changes.apply(this.startState.doc);
      this._state = EditorState._create(doc, this.selection);
    }
    return this._state;
  }

  annotation<T>(type: AnnotationType<T>): T | undefined {
    for (let i = 0; i < this.annotations.length; i++) {
      const a = this.annotations[i]!;
      if ((a.type as unknown) === type) return a.value as T;
    }
    return undefined;
  }

  /** True when the userEvent is `event` or a sub-event of it ('input' matches 'input.type'). */
  isUserEvent(event: string): boolean {
    const e = this.annotation(Transaction.userEvent);
    return !!e && (e === event || (e.length > event.length && e.startsWith(event) && e.charCodeAt(event.length) === 46));
  }
}

export interface EditorStateConfig {
  readonly doc?: string | TextBuffer;
  readonly selection?: SelectionSet | { readonly anchor: number; readonly head?: number };
}

export class EditorState {
  private constructor(
    readonly doc: TextBuffer,
    readonly selection: SelectionSet,
  ) {}

  static create(config: EditorStateConfig = {}): EditorState {
    const doc = config.doc instanceof TextBuffer ? config.doc : TextBuffer.of(config.doc ?? '');
    const selection = toSelection(config.selection) ?? SelectionSet.cursor(0);
    checkSelection(selection, doc.length);
    return new EditorState(doc, selection);
  }

  /** @internal */
  static _create(doc: TextBuffer, selection: SelectionSet): EditorState {
    return new EditorState(doc, selection);
  }

  sliceDoc(from = 0, to: number = this.doc.length): string {
    return this.doc.sliceString(from, to);
  }

  /** Creates a transaction. Multi-cursor edits are one ChangeSet: one undo step, one invalidation. */
  update(spec: TransactionSpec): Transaction {
    const len = this.doc.length;
    const changes =
      spec.changes instanceof ChangeSet
        ? spec.changes
        : spec.changes
          ? ChangeSet.of(spec.changes, len)
          : ChangeSet.empty(len);
    if (changes.length !== len) {
      throw new RangeError(`change set length ${changes.length} does not match document length ${len}`);
    }
    const explicit = toSelection(spec.selection);
    const selection = explicit ?? this.selection.map(changes);
    checkSelection(selection, changes.newLength);

    const effects: StateEffect<unknown>[] = spec.effects
      ? Array.isArray(spec.effects)
        ? spec.effects.slice()
        : [spec.effects as StateEffect<unknown>]
      : [];
    const annotations: Annotation<unknown>[] = spec.annotations
      ? Array.isArray(spec.annotations)
        ? spec.annotations.slice()
        : [spec.annotations as Annotation<unknown>]
      : [];
    if (spec.userEvent) annotations.push(Transaction.userEvent.of(spec.userEvent));
    return new Transaction(this, changes, selection, effects, annotations, !!spec.scrollIntoView, explicit !== null);
  }
}

function toSelection(sel: TransactionSpec['selection']): SelectionSet | null {
  if (!sel) return null;
  if (sel instanceof SelectionSet) return sel;
  return SelectionSet.range(sel.anchor, sel.head ?? sel.anchor);
}

function checkSelection(sel: SelectionSet, length: number): void {
  if (sel.max > length) throw new RangeError(`selection position ${sel.max} is outside the document (length ${length})`);
}
