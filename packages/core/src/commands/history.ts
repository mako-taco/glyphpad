import type { ChangeSet } from '../state/change-set.js';
import { AnnotationType } from '../state/effect.js';
import { Facet, StateField, type Extension } from '../state/extension.js';
import type { SelectionSet } from '../state/selection.js';
import { Transaction, type EditorState } from '../state/transaction.js';
import type { StateCommand } from './command.js';

// Undo history (plan §4.4). A group is one undo step: the composed changes of consecutive
// transactions that share a userEvent type ('input', 'delete'), arrive within `groupDelay` ms of
// each other and touch the previous transaction's changed ranges. 'command.*' transactions,
// unlabelled transactions and `isolateHistory` ones are always their own group.

export interface HistoryConfig {
  /** Undo groups kept. Default 200. */
  readonly depth?: number;
  /** Max ms between transactions merged into one group. Default 500. */
  readonly groupDelay?: number;
}

const historyConfig = Facet.define<HistoryConfig, Required<HistoryConfig>>({
  combine: (values) => {
    let depth = 200;
    let groupDelay = 500;
    for (let i = values.length - 1; i >= 0; i--) {
      const v = values[i]!;
      if (v.depth !== undefined) depth = v.depth;
      if (v.groupDelay !== undefined) groupDelay = v.groupDelay;
    }
    return { depth, groupDelay };
  },
  compare: (a, b) => a.depth === b.depth && a.groupDelay === b.groupDelay,
  name: 'historyConfig',
});

/** Selection history entries kept for undoSelection. */
const SELECTION_DEPTH = 100;

export class HistoryGroup {
  constructor(
    /** Forward changes, from the document before the group. */
    readonly changes: ChangeSet,
    /** Changes that undo the group, from the document after it. */
    readonly inverted: ChangeSet,
    readonly selectionBefore: SelectionSet,
    readonly selectionAfter: SelectionSet,
    /** @internal */ readonly time: number,
    /** @internal Merge key: the userEvent's first segment, or '' when the group never merges. */
    readonly key: string,
    /** @internal The last transaction's changed ranges as [from, to, …] in the document after the group. */
    readonly ranges: readonly number[],
    /** @internal No further transaction merges into this group. */
    readonly sealed: boolean,
  ) {}
}

/** Persistent list node: push, pop and replace-top are O(1) and share structure. */
class Stack<T> {
  constructor(
    readonly top: T,
    readonly rest: Stack<T> | null,
    /** Nodes in this list, including dropped ones below the reachable size. */
    readonly length: number,
  ) {}
}

// Stacks keep a reachable size separate from the list length: entries past `depth` are dropped
// lazily, rebuilding the list once every TRIM_SLACK pushes instead of on every push when full.
const TRIM_SLACK = 32;

function push<T>(stack: Stack<T> | null, item: T, depth: number): Stack<T> {
  const length = stack ? stack.length : 0;
  if (length < depth + TRIM_SLACK) return new Stack(item, stack, length + 1);
  return new Stack(item, truncate(stack, depth - 1), depth);
}

function truncate<T>(stack: Stack<T> | null, n: number): Stack<T> | null {
  if (!stack || n <= 0) return null;
  const items: T[] = [];
  for (let s: Stack<T> | null = stack; s && items.length < n; s = s.rest) items.push(s.top);
  return fromItems(items);
}

function fromItems<T>(items: readonly T[]): Stack<T> | null {
  let out: Stack<T> | null = null;
  for (let i = items.length - 1; i >= 0; i--) out = new Stack(items[i]!, out, (out ? out.length : 0) + 1);
  return out;
}

function mapStack(stack: Stack<SelectionSet> | null, size: number, changes: ChangeSet): Stack<SelectionSet> | null {
  const items: SelectionSet[] = [];
  for (let s: Stack<SelectionSet> | null = stack; s && items.length < size; s = s.rest) items.push(s.top.map(changes));
  return fromItems(items);
}

/** Document changes composed into the pending selection mapping before it's flushed eagerly. */
const MAX_PENDING_CHANGES = 64;

class HistoryState {
  constructor(
    readonly done: Stack<HistoryGroup> | null,
    readonly doneSize: number,
    readonly undone: Stack<HistoryGroup> | null,
    readonly undoneSize: number,
    readonly selDone: Stack<SelectionSet> | null,
    readonly selDoneSize: number,
    readonly selUndone: Stack<SelectionSet> | null,
    readonly selUndoneSize: number,
    /**
     * Document changes since the selection stacks were last mapped. Mapping is deferred to the
     * next selection event so a keystroke doesn't map every stored selection.
     */
    readonly pendingSel: ChangeSet | null,
  ) {}

  withDocStacks(done: Stack<HistoryGroup> | null, doneSize: number, undone: Stack<HistoryGroup> | null, undoneSize: number, changes: ChangeSet): HistoryState {
    const hasSel = this.selDoneSize > 0 || this.selUndoneSize > 0;
    let pending = hasSel ? (this.pendingSel ? this.pendingSel.compose(changes) : changes) : null;
    let selDone = this.selDone;
    let selUndone = this.selUndone;
    if (pending && pending.changeCount > MAX_PENDING_CHANGES) {
      selDone = mapStack(selDone, this.selDoneSize, pending);
      selUndone = mapStack(selUndone, this.selUndoneSize, pending);
      pending = null;
    }
    return new HistoryState(done, doneSize, undone, undoneSize, selDone, this.selDoneSize, selUndone, this.selUndoneSize, pending);
  }

  /** The selection stacks mapped to the current document. */
  flushSelections(): HistoryState {
    if (!this.pendingSel) return this;
    return new HistoryState(
      this.done,
      this.doneSize,
      this.undone,
      this.undoneSize,
      mapStack(this.selDone, this.selDoneSize, this.pendingSel),
      this.selDoneSize,
      mapStack(this.selUndone, this.selUndoneSize, this.pendingSel),
      this.selUndoneSize,
      null,
    );
  }
}

const EMPTY = new HistoryState(null, 0, null, 0, null, 0, null, 0, null);

type HistoryAction = 'undo' | 'redo' | 'undoSelection' | 'redoSelection';
const fromHistory = AnnotationType.define<HistoryAction>('fromHistory');

function groupKey(tr: Transaction): string {
  const event = tr.annotation(Transaction.userEvent);
  if (!event) return '';
  const dot = event.indexOf('.');
  const head = dot < 0 ? event : event.slice(0, dot);
  return head === 'input' || head === 'delete' ? head : '';
}

function changedRanges(changes: ChangeSet): number[] {
  const out: number[] = [];
  changes.iterChanges((_fa, _ta, fromB, toB) => {
    out.push(fromB, toB);
  });
  return out;
}

function adjacent(ranges: readonly number[], changes: ChangeSet): boolean {
  for (let i = 0; i < ranges.length; i += 2) {
    if (changes.touchesRange(ranges[i]!, ranges[i + 1]!)) return true;
  }
  return false;
}

function sealGroup(g: HistoryGroup): HistoryGroup {
  return g.sealed ? g : new HistoryGroup(g.changes, g.inverted, g.selectionBefore, g.selectionAfter, g.time, g.key, g.ranges, true);
}

function sealTop(done: Stack<HistoryGroup> | null): Stack<HistoryGroup> | null {
  if (!done || done.top.sealed) return done;
  return new Stack(sealGroup(done.top), done.rest, done.length);
}

function applyTransaction(h: HistoryState, tr: Transaction): HistoryState {
  if (tr.annotation(Transaction.composition) === true) return h;
  const action = tr.annotation(fromHistory);
  const { depth, groupDelay } = tr.startState.facet(historyConfig);

  if (action === 'undo') {
    if (h.doneSize === 0) return h;
    const g = sealGroup(h.done!.top);
    return h.withDocStacks(h.done!.rest, h.doneSize - 1, push(h.undoneSize > 0 ? h.undone : null, g, depth), Math.min(depth, h.undoneSize + 1), tr.changes);
  }
  if (action === 'redo') {
    if (h.undoneSize === 0) return h;
    const g = sealGroup(h.undone!.top);
    return h.withDocStacks(push(h.doneSize > 0 ? h.done : null, g, depth), Math.min(depth, h.doneSize + 1), h.undone!.rest, h.undoneSize - 1, tr.changes);
  }
  if (action === 'undoSelection' || action === 'redoSelection') {
    const f = h.flushSelections();
    const current = tr.startState.selection;
    const done = sealTop(f.done);
    if (action === 'undoSelection') {
      if (f.selDoneSize === 0) return h;
      return new HistoryState(done, f.doneSize, f.undone, f.undoneSize, f.selDone!.rest, f.selDoneSize - 1, push(f.selUndoneSize > 0 ? f.selUndone : null, current, SELECTION_DEPTH), Math.min(SELECTION_DEPTH, f.selUndoneSize + 1), null);
    }
    if (f.selUndoneSize === 0) return h;
    return new HistoryState(done, f.doneSize, f.undone, f.undoneSize, push(f.selDoneSize > 0 ? f.selDone : null, current, SELECTION_DEPTH), Math.min(SELECTION_DEPTH, f.selDoneSize + 1), f.selUndone!.rest, f.selUndoneSize - 1, null);
  }

  if (tr.docChanged) {
    if (tr.annotation(Transaction.addToHistory) === false) {
      // Rebasing stored groups over foreign changes isn't supported (no collaboration, plan §1):
      // a change outside history makes the stored groups inapplicable, so they're dropped.
      return h.withDocStacks(null, 0, null, 0, tr.changes);
    }
    const key = groupKey(tr);
    const isolate = tr.annotation(Transaction.isolateHistory) === true;
    const top = h.doneSize > 0 ? h.done!.top : null;
    if (top && !top.sealed && !isolate && key !== '' && top.key === key && tr.time - top.time <= groupDelay && adjacent(top.ranges, tr.changes)) {
      const merged = new HistoryGroup(
        top.changes.compose(tr.changes),
        tr.changes.invert(tr.startState.doc).compose(top.inverted),
        top.selectionBefore,
        tr.selection,
        tr.time,
        key,
        changedRanges(tr.changes),
        false,
      );
      return h.withDocStacks(new Stack(merged, h.done!.rest, h.done!.length), h.doneSize, null, 0, tr.changes);
    }
    const group = new HistoryGroup(
      tr.changes,
      tr.changes.invert(tr.startState.doc),
      tr.startState.selection,
      tr.selection,
      tr.time,
      key,
      changedRanges(tr.changes),
      isolate || key === '',
    );
    const below = isolate ? sealTop(h.done) : h.done;
    return h.withDocStacks(push(h.doneSize > 0 ? below : null, group, depth), Math.min(depth, h.doneSize + 1), null, 0, tr.changes);
  }

  if (tr.selectionSet && !tr.selection.eq(tr.startState.selection)) {
    const f = h.flushSelections();
    return new HistoryState(
      sealTop(f.done),
      f.doneSize,
      f.undone,
      f.undoneSize,
      push(f.selDoneSize > 0 ? f.selDone : null, tr.startState.selection, SELECTION_DEPTH),
      Math.min(SELECTION_DEPTH, f.selDoneSize + 1),
      null,
      0,
      null,
    );
  }
  return h;
}

const historyField = StateField.define<HistoryState>({
  create: () => EMPTY,
  update: applyTransaction,
  name: 'history',
});

/** The undo history extension. */
export function history(config: HistoryConfig = {}): Extension {
  return [historyField, historyConfig.of(config)];
}

/** Undo groups available. 0 without the history extension. */
export function undoDepth(state: EditorState): number {
  return state.field(historyField, false)?.doneSize ?? 0;
}

/** Redo groups available. */
export function redoDepth(state: EditorState): number {
  return state.field(historyField, false)?.undoneSize ?? 0;
}

/** Selection-history entries available to undoSelection. */
export function undoSelectionDepth(state: EditorState): number {
  return state.field(historyField, false)?.selDoneSize ?? 0;
}

export function redoSelectionDepth(state: EditorState): number {
  return state.field(historyField, false)?.selUndoneSize ?? 0;
}

function historyCommand(action: 'undo' | 'redo'): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false;
    const h = state.field(historyField, false);
    if (!h || (action === 'undo' ? h.doneSize : h.undoneSize) === 0) return false;
    const g = (action === 'undo' ? h.done : h.undone)!.top;
    dispatch(
      state.update({
        changes: action === 'undo' ? g.inverted : g.changes,
        selection: action === 'undo' ? g.selectionBefore : g.selectionAfter,
        annotations: fromHistory.of(action),
        userEvent: action,
        scrollIntoView: true,
      }),
    );
    return true;
  };
}

function selectionHistoryCommand(action: 'undoSelection' | 'redoSelection'): StateCommand {
  return ({ state, dispatch }) => {
    const h = state.field(historyField, false);
    if (!h) return false;
    if ((action === 'undoSelection' ? h.selDoneSize : h.selUndoneSize) === 0) return false;
    const f = h.flushSelections();
    const top = (action === 'undoSelection' ? f.selDone : f.selUndone)!.top;
    dispatch(state.update({ selection: top, annotations: fromHistory.of(action), userEvent: `select.${action}`, scrollIntoView: true }));
    return true;
  };
}

export const undo: StateCommand = historyCommand('undo');
export const redo: StateCommand = historyCommand('redo');
/** Restores the selection before the last selection change (VS Code's cursorUndo). */
export const undoSelection: StateCommand = selectionHistoryCommand('undoSelection');
export const redoSelection: StateCommand = selectionHistoryCommand('redoSelection');
