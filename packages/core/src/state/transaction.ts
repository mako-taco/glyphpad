import { TextBuffer } from '../text/piece-tree.js';
import { ChangeSet, type ChangeSpec } from './change-set.js';
import { Annotation, AnnotationType, StateEffect } from './effect.js';
import {
  compartmentEffect,
  computeSlot,
  Configuration,
  Facet,
  SLOT_COMPUTING,
  SLOT_RESOLVED,
  type Compartment,
  type Extension,
  type StateField,
} from './extension.js';
import { SelectionSet } from './selection.js';

export { Annotation, AnnotationType, StateEffect, StateEffectType } from './effect.js';

// Transactions and the immutable editor state (plan §4.2), configured by extensions (§8.1).

export interface TransactionSpec {
  readonly changes?: ChangeSpec | readonly ChangeSpec[] | ChangeSet;
  /** Selection after the transaction, in new-document coordinates. Defaults to the mapped selection. */
  readonly selection?: SelectionSet | { readonly anchor: number; readonly head?: number };
  // oxlint-disable-next-line typescript/no-explicit-any -- effect types are invariant in T
  readonly effects?: StateEffect<any> | readonly StateEffect<any>[];
  readonly annotations?: Annotation<unknown> | readonly Annotation<unknown>[];
  /** Shorthand for the `Transaction.userEvent` annotation, e.g. 'input.type' or 'delete.backward'. */
  readonly userEvent?: string;
  readonly scrollIntoView?: boolean;
  /** Timestamp in ms (history grouping). Defaults to `Date.now()`; views pass their frame clock. */
  readonly time?: number;
  /** `false` skips the transaction filters (§8.7). */
  readonly filter?: boolean;
}

/** What a transaction filter returns: the transaction, a replacement, or null to cancel it. */
export type TransactionFilterResult = Transaction | TransactionSpec | null;

export class Transaction {
  /** userEvent annotation: 'input.type', 'delete.backward', 'paste', 'select.pointer', 'command.<id>', … */
  static readonly userEvent = AnnotationType.define<string>('userEvent');
  /** Forces an undo-group boundary before and after this transaction (plan §4.4). */
  static readonly isolateHistory = AnnotationType.define<boolean>('isolateHistory');
  /** `false` keeps the transaction out of the undo history. */
  static readonly addToHistory = AnnotationType.define<boolean>('addToHistory');
  /**
   * An IME composition preview (plan §13.2). History ignores it entirely: the view reverts every
   * preview before it commits the composed text as one transaction, so stored groups stay valid.
   */
  static readonly composition = AnnotationType.define<boolean>('composition');

  /** @internal */
  _state: EditorState | null = null;

  /** @internal */
  constructor(
    readonly startState: EditorState,
    readonly changes: ChangeSet,
    readonly selection: SelectionSet,
    readonly effects: readonly StateEffect<unknown>[],
    readonly annotations: readonly Annotation<unknown>[],
    readonly scrollIntoView: boolean,
    readonly selectionSet: boolean,
    readonly time: number,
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
      EditorState._fromTransaction(this, doc);
    }
    return this._state!;
  }

  /** True when an effect changes the configuration. */
  get reconfigured(): boolean {
    for (let i = 0; i < this.effects.length; i++) {
      const e = this.effects[i]!;
      if (e.is(compartmentEffect) || e.is(StateEffect.reconfigure) || e.is(StateEffect.appendConfig)) return true;
    }
    return false;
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
  readonly extensions?: Extension;
}

const firstOr =
  <T>(fallback: T) =>
  (values: readonly T[]): T =>
    values.length > 0 ? values[0]! : fallback;

export class EditorState {
  /** Columns per tab stop. Default 4. */
  static readonly tabSize = Facet.define<number, number>({ combine: firstOr(4), name: 'tabSize' });
  /** One level of indentation. Default four spaces. */
  static readonly indentUnit = Facet.define<string, string>({ combine: firstOr('    '), name: 'indentUnit' });
  /** Editing commands return false when true. Default false. */
  static readonly readOnly = Facet.define<boolean, boolean>({ combine: firstOr(false), name: 'readOnly' });
  /** Extra characters that count as word characters, beyond letters, digits and `_`. */
  static readonly wordChars = Facet.define<string, string>({ combine: (v) => v.join(''), name: 'wordChars' });
  /**
   * Veto or rewrite transactions (§8.7), highest precedence first. A filter returns the transaction
   * unchanged, a replacement (a spec is created on the start state, unfiltered), or null to cancel
   * it: the result keeps the document and selection and carries no effects.
   */
  static readonly transactionFilter = Facet.define<(tr: Transaction) => TransactionFilterResult>({ name: 'transactionFilter' });
  /** Adds effects or annotations to transactions after the filters ran (§8.7). */
  static readonly transactionExtender = Facet.define<(tr: Transaction) => Pick<TransactionSpec, 'effects' | 'annotations'> | null>({
    name: 'transactionExtender',
  });

  /** @internal */
  readonly _values: unknown[];
  /** @internal */
  readonly _status: Uint8Array;
  /** @internal Set while the state is being derived from a transaction. */
  _tr: Transaction | null;

  private constructor(
    readonly config: Configuration,
    readonly doc: TextBuffer,
    readonly selection: SelectionSet,
    tr: Transaction | null,
  ) {
    const n = config.slots.length;
    // mem-allow: one array per state, sized by the dynamic slot count
    this._values = n > 0 ? Array.from<unknown>({ length: n }) : EMPTY_VALUES;
    this._status = n > 0 ? new Uint8Array(n) : EMPTY_STATUS;
    this._tr = tr;
  }

  static create(config: EditorStateConfig = {}): EditorState {
    const doc = config.doc instanceof TextBuffer ? config.doc : TextBuffer.of(config.doc ?? '');
    const selection = toSelection(config.selection) ?? SelectionSet.cursor(0);
    checkSelection(selection, doc.length);
    const conf = Configuration.resolve(config.extensions ?? [], new Map(), null);
    const state = new EditorState(conf, doc, selection, null);
    state._resolveAll();
    return state;
  }

  /** @internal */
  static _fromTransaction(tr: Transaction, doc: TextBuffer): EditorState {
    const start = tr.startState;
    let config = start.config;
    if (tr.reconfigured) {
      let base = config.base;
      let compartments: Map<Compartment, Extension> | null = null;
      for (const e of tr.effects) {
        if (e.is(compartmentEffect)) {
          compartments ??= new Map(config.compartments);
          compartments.set(e.value.compartment, e.value.extension);
        } else if (e.is(StateEffect.reconfigure)) {
          base = e.value;
        } else if (e.is(StateEffect.appendConfig)) {
          base = [base, e.value];
        }
      }
      config = Configuration.resolve(base, compartments ?? config.compartments, start);
    }
    const state = new EditorState(config, doc, tr.selection, tr);
    tr._state = state;
    state._resolveAll();
    return state;
  }

  /** The output of a facet (its default when nothing provides it). @hot */
  // oxlint-disable-next-line typescript/no-explicit-any -- the input type doesn't matter to readers
  facet<Output>(facet: Facet<any, Output>): Output {
    const addr = this.config.addrOf(facet.id);
    if (addr === -1) return facet.default;
    if (addr < -1) return this.config.staticValues[-(addr + 2)] as Output;
    return this._ensure(addr) as Output;
  }

  /** A field's value. Throws when the field isn't configured, unless `require` is false. @hot */
  field<T>(field: StateField<T>): T;
  field<T>(field: StateField<T>, require: false): T | undefined;
  field<T>(field: StateField<T>, require = true): T | undefined {
    const addr = this.config.addrOf(field.id);
    if (addr < 0) {
      if (require) throw new RangeError(`state field ${field.name} is not in the configuration`);
      return undefined;
    }
    return this._ensure(addr) as T;
  }

  get tabSize(): number {
    return this.facet(EditorState.tabSize);
  }

  get readOnly(): boolean {
    return this.facet(EditorState.readOnly);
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
    const time = spec.time ?? Date.now();
    const tr = new Transaction(this, changes, selection, effects, annotations, !!spec.scrollIntoView, explicit !== null, time);
    return spec.filter === false ? tr : this._filter(tr);
  }

  /** @cold Runs the transaction filters and extenders (§8.7). */
  private _filter(tr: Transaction): Transaction {
    const filters = this.facet(EditorState.transactionFilter);
    for (let i = 0; i < filters.length; i++) {
      const r = filters[i]!(tr);
      if (r === tr) continue;
      tr =
        r === null
          ? new Transaction(this, ChangeSet.empty(this.doc.length), this.selection, [], tr.annotations, false, false, tr.time)
          : r instanceof Transaction
            ? r
            : this.update({ time: tr.time, ...r, filter: false });
    }
    const extenders = this.facet(EditorState.transactionExtender);
    for (let i = 0; i < extenders.length; i++) {
      const x = extenders[i]!(tr);
      if (x === null) continue;
      const e = x.effects ?? [];
      const a = x.annotations ?? [];
      tr = new Transaction(
        this,
        tr.changes,
        tr.selection,
        tr.effects.concat(e as readonly StateEffect<unknown>[]),
        tr.annotations.concat(a as readonly Annotation<unknown>[]),
        tr.scrollIntoView,
        tr.selectionSet,
        tr.time,
      );
    }
    return tr;
  }

  /** @internal */
  _ensure(addr: number): unknown {
    const status = this._status[addr]!;
    if (status & SLOT_RESOLVED) return this._values[addr];
    if (status & SLOT_COMPUTING) throw new Error('cyclic dependency between facets and/or state fields');
    this._status[addr] = status | SLOT_COMPUTING;
    const value = computeSlot(this, addr, this._tr);
    this._values[addr] = value;
    this._status[addr] = (this._status[addr]! & ~SLOT_COMPUTING) | SLOT_RESOLVED;
    return value;
  }

  /** Resolves every slot, then drops the transaction so states don't retain their history. */
  private _resolveAll(): void {
    for (let i = 0; i < this._values.length; i++) this._ensure(i);
    this._tr = null;
  }
}

const EMPTY_VALUES: unknown[] = [];
const EMPTY_STATUS = new Uint8Array(0);

function toSelection(sel: TransactionSpec['selection']): SelectionSet | null {
  if (!sel) return null;
  if (sel instanceof SelectionSet) return sel;
  return SelectionSet.range(sel.anchor, sel.head ?? sel.anchor);
}

function checkSelection(sel: SelectionSet, length: number): void {
  if (sel.max > length) throw new RangeError(`selection position ${sel.max} is outside the document (length ${length})`);
}
