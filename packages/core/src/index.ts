// Memory discipline (plan §3.5)
export { BorrowSlot } from './mem/borrow.js';
export { BufferPool, type BufferPoolOptions } from './mem/buffer-pool.js';
export { BorrowMutationError, PoolHandleError, PoolLeakError, StaleBorrowError, devOptions } from './mem/dev.js';
export { FrameArena, type FrameArenaOptions } from './mem/frame-arena.js';
export { GrowableArray } from './mem/growable.js';
export { HandlePool, ownerId, ownerName, type HandlePoolOptions, type PoolStats } from './mem/handle-pool.js';
export type {
  IsDeepReadonly,
  ReadonlyFloat32Array,
  ReadonlyFloat64Array,
  ReadonlyInt16Array,
  ReadonlyInt32Array,
  ReadonlyInt8Array,
  ReadonlyTypedArrayOf,
  ReadonlyUint16Array,
  ReadonlyUint32Array,
  ReadonlyUint8Array,
  ReadonlyUint8ClampedArray,
  TypedArray,
  WritableKeys,
} from './mem/readonly.js';

// Text
export { detectEol, normalizeEol, type LineEnding } from './text/eol.js';
export { CHUNK_SIZE, TextBuffer, type ChunkVisitor, type Line } from './text/piece-tree.js';

// State
export { ChangeSet, ChangeSetBuilder, type ChangeSpec, type ChangeVisitor } from './state/change-set.js';
export { SelectionBuilder, SelectionSet, type SelectionAccessor, type SelectionRange } from './state/selection.js';
export { Annotation, AnnotationType, StateEffect, StateEffectType } from './state/effect.js';
export {
  Compartment,
  Configuration,
  Facet,
  Prec,
  StateField,
  type CompartmentReconfiguration,
  type Extension,
  type FacetConfig,
  type Slot,
  type StateFieldConfig,
} from './state/extension.js';
export { EditorState, Transaction, type EditorStateConfig, type TransactionSpec } from './state/transaction.js';

// Commands (headless)
export { commands, type AnyStateCommand, type CommandCategory, type CommandInfo, type CommandTarget, type StateCommand } from './commands/command.js';
export * from './commands/editing.js';
export {
  history,
  HistoryGroup,
  redo,
  redoDepth,
  redoSelection,
  redoSelectionDepth,
  undo,
  undoDepth,
  undoSelection,
  undoSelectionDepth,
  type HistoryConfig,
} from './commands/history.js';
export { builtinCommands, getCommand, isCommandEnabled, listCommands, runCommand } from './commands/registry.js';
export * from './commands/selection.js';
export { columnAt, posAtColumn } from './commands/text.js';

// Struct-of-arrays containers
export { Interner, ScopeTable, StyleTable, parseColor, STYLE_BOLD, STYLE_ITALIC, STYLE_SQUIGGLE, STYLE_STRIKE, STYLE_UNDERLINE, type StyleSpec } from './soa/intern.js';
export { BLOCK_SIZE, ChunkedLineTable, LineColumn, type ColumnCtor, type LineTableOptions } from './soa/line-table.js';
export { BLOCK_CHUNKS, CHUNK_RANGES, RangeBlock, RangeChunk, RangeCursor, RangeSet, RangeSetBuilder } from './soa/range-set.js';
