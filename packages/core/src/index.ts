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
export {
  Annotation,
  AnnotationType,
  EditorState,
  StateEffect,
  StateEffectType,
  Transaction,
  type EditorStateConfig,
  type TransactionSpec,
} from './state/transaction.js';

// Struct-of-arrays containers
export { Interner, ScopeTable, StyleTable, parseColor, STYLE_BOLD, STYLE_ITALIC, STYLE_SQUIGGLE, STYLE_STRIKE, STYLE_UNDERLINE, type StyleSpec } from './soa/intern.js';
export { BLOCK_SIZE, ChunkedLineTable, LineColumn, type ColumnCtor, type LineTableOptions } from './soa/line-table.js';
export { BLOCK_CHUNKS, CHUNK_RANGES, RangeBlock, RangeChunk, RangeCursor, RangeSet, RangeSetBuilder } from './soa/range-set.js';
