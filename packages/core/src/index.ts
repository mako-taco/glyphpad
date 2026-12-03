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
export { EditorState, Transaction, type EditorStateConfig, type TransactionFilterResult, type TransactionSpec } from './state/transaction.js';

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
export { boxOf, boxSelectDown, boxSelection, boxSelectLeft, boxSelectRight, boxSelectUp, moveBox } from './commands/box.js';
export { charClass, CLASS_NEWLINE, CLASS_PUNCT, CLASS_SPACE, CLASS_WORD, columnAt, posAtColumn } from './commands/text.js';

// Struct-of-arrays containers
export { Interner, ScopeTable, StyleTable, parseColor, STYLE_BOLD, STYLE_ITALIC, STYLE_SQUIGGLE, STYLE_STRIKE, STYLE_UNDERLINE, type StyleSpec } from './soa/intern.js';
export { BLOCK_SIZE, ChunkedLineTable, LineColumn, type ColumnCtor, type LineTableOptions } from './soa/line-table.js';
export { BLOCK_CHUNKS, CHUNK_RANGES, RangeBlock, RangeChunk, RangeCursor, RangeSet, RangeSetBuilder } from './soa/range-set.js';

// Grid layout (plan §5)
export { CELL_EXTEND, CELL_INVISIBLE, CELL_NARROW, CELL_REGIONAL, CELL_WIDE, cellClass } from './layout/width.js';
export { UNICODE_VERSION } from './layout/width-data.js';
export { cellColumnAt, INFO_CELLS, INFO_COLOR, INFO_INVISIBLE, INFO_MULTI, LineCells, lineColumns, NO_LIMIT, posAtCellColumn, scanEnd, scanLine } from './layout/grid.js';
export { LONG_LINE, LongLineCache, LongLineIndex } from './layout/long-lines.js';
export { ROW_DIRTY, ROW_LONG, ROW_TEXEL_DIRTY, RowTable } from './layout/row-table.js';

// Frame loop (plan §3.1)
export { DIRTY_ALL, DIRTY_SCROLLBARS, DIRTY_SELECTION, DIRTY_SIZE, DIRTY_VIEWPORT, DirtySet, DoubleDirtySet } from './frame/dirty.js';
export { FrameScheduler, IDLE_SLICE_MS, type FrameBudgetGroup, type FrameClient, type FrameHost, type IdleTask } from './frame/scheduler.js';
export * from './frame/stats.js';

// Rendering (plan §6, §7)
export { GLYPH_COLOR, GlyphAtlas, type AtlasFont } from './render/atlas.js';
export { GpuDevice, type GpuDeviceOptions } from './render/device.js';
export { canvas2dRenderer, type Canvas2DFactory, type RenderDevice } from './render/renderer.js';
export { RECT_FLOATS } from './render/surface.js';
export { InstanceStreams, MAX_CLASS, MERGE_GAP, MIN_CLASS, STREAM_CELL, STREAM_COUNT, STREAM_FG, STREAM_GLYPH } from './render/instances.js';
export { Surface } from './render/surface.js';

// GPU extension point (plan §7.5): pass types and the hook `glyphpad/gpu` installs itself through.
// The `renderPass` facet, `fullscreenPass` and the frame graph are in `glyphpad/gpu`.
export type { FrameInfo } from './render/frame-info.js';
export { FRAME_FLOATS } from './render/frame-info.js';
export { frameClock } from './frame/clock.js';
export {
  installFrameGraph,
  STAGE_POST,
  STAGE_SCENE_BG,
  STAGE_SCENE_OVERLAY,
  STAGE_SCENE_TEXT,
  type DeviceContext,
  type FrameGraphModule,
  type PassBudget,
  type PassCaps,
  type PassContext,
  type PassFormat,
  type PassIO,
  type PassProgram,
  type PassStage,
  type PassTarget,
  type PassTexture,
  type RenderPassSpec,
  type TargetDesc,
  type TextureDesc,
} from './render/pass.js';
export type { PassStat } from './gpu/graph.js';

// View (plan §9.5, §9.6)
export { EditorView, type ContextMenuListener, type EditorViewConfig, type FrameHold, type ScrollbarOptions, statsOverlayView, type StatsOverlayFactory, type ViewEvent, type ViewListener, type WheelOptions } from './view/editor-view.js';
export { classRunAt, extendByUnit, type ContextMenuInfo, type MouseOptions } from './view/mouse.js';
export { CLIPBOARD_MIME, copyLinesPayload, copyPayload, cutSpec, pasteSpec, readPayload, type ClipboardPayload } from './view/clipboard.js';
export { contextKey, ContextKeys, detectPlatform, type ContextKeyInfo, type ContextKeySpec, type ContextKeyType, type ContextListener, type ContextValue } from './view/context-keys.js';
export { diffText, type TextDiff } from './view/input.js';
export {
  cancelHandlers,
  codeId,
  codeName,
  COMPOSITION_END,
  COMPOSITION_START,
  COMPOSITION_UPDATE,
  defaultInputIntents,
  eventMods,
  inputHooks,
  inputIntents,
  keyId,
  keyName,
  keystroke,
  MOD_ALT,
  MOD_CTRL,
  MOD_META,
  MOD_SHIFT,
  nativeSelectionSync,
  type CompositionInfo,
  type InputHooks,
  type KeyInfo,
} from './view/input-hooks.js';
export { viewCommands, ViewCommandRegistry, type CommandChangeListener, type ScrollToLineArgs, type TypeArgs } from './view/view-commands.js';
export { DEFAULT_FAMILY, measureFont, type FontOptions, type GridMetrics } from './view/metrics.js';
export { DOM_DELTA_LINE, DOM_DELTA_PAGE, DOM_DELTA_PIXEL, easeOut, isNotchedWheel, normalizeWheel, scrollForThumb, thumb, thumbGeometry } from './view/scroll.js';
export { darkTheme, lightTheme, type Theme } from './view/theme.js';

// Extension API (plan §8.2–§8.7)
export {
  Decoration,
  decorations,
  domEventHandlers,
  exceptionSink,
  gutter,
  gutters,
  inputHandler,
  logException,
  mouseSelectionStyle,
  renderLayer,
  hiddenLines,
  styles,
  updateListener,
  ViewPlugin,
  ViewUpdate,
  type DomEventHandler,
  type DomEventHandlers,
  type GutterSpec,
  type LayerSink,
  type MouseSelectionStyle,
  type PluginSpec,
  type PluginValue,
  type RenderLayer,
} from './view/plugin.js';

// Benchmark hooks (benchmark plan §4.6): null outside __BENCH__ builds
export { bench, type BenchHooks } from './bench.js';
export type { TestClock } from './frame/test-clock.js';
export type { GLSpy } from './render/gl-spy.js';
