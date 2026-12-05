# WebGL Code Editor Library — Design & Milestone Plan

Working name: **`glyphpad`** (placeholder). A framework-agnostic TypeScript library for **high-performance code editing**, rendered on a WebGL2 canvas. Text is laid out on a **fixed-width monospace cell grid**. It ships multiple cursors and selections, full mouse interaction, a public command API, pluggable syntax highlighting, and a deep plugin (extension) API.

*Revision 2 (Dec 2, 2026):* the scope is now a code editor only. Collaboration, mixed fonts and rich text are gone. Layout is a monospace grid. The plugin API, mouse handling and command API are expanded. A game-style performance architecture (§3) is added as a core constraint: a requestAnimationFrame frame loop decoupled from model updates, and struct-of-arrays data throughout.

*Revision 3 (Dec 2, 2026):* the project is now **three packages**.
- **`glyphpad`** (core) has **no key bindings and no keymap concept**. It exposes a complete command API, context keys and low-level input hooks (§8.3, §10.1).
- **`@glyphpad/keys`** is a standalone, allocation-free keybinding library (§11).
- **`apps/demo`** is a demo editor that combines the two and ships a VS Code-like keymap (§12).
Plugins also get a GPU extension point for custom render passes and post-processing, with motion blur as the worked example (§7.5).

*Revision 4 (Dec 2, 2026):* a project-wide **memory discipline** (§3.5, rules MEM-1 to MEM-9) now applies to all three packages. It covers primitives and typed arrays first, no allocation on hot paths, one reused readonly instance per payload kind, dev-only mutation and retention checks, and pools for unavoidable objects. An API audit removed allocations from selections, geometry queries, events, command arguments and keybinding match results.

*Revision 5 (Dec 2, 2026), after M0/M1 implementation:* D1, D2, D10 and D16 are decided with spike data (§22). Toolchain: oxlint with a JS plugin instead of ESLint, TypeScript 7 (native compiler), esbuild for bundles, and size-limit reporting brotli (§3.5, §18). Lines are **0-based** in every API (§4.1). The RangeSet is a two-level chunk tree (§3.2), the dev borrow Proxy is cached per owner (§3.5), DOM-measured baselines replace the metric formula (§5.1), and history, Facet/StateField/Compartment, `StateCommand` and the headless commands move to milestone M1b (§20). Spike numbers are in [`../internal/m0-spike-results.md`](../internal/m0-spike-results.md).

*Revision 6 (Dec 2, 2026), after M1b:* history, the extension model, `StateCommand`, the command registry facet and 67 headless commands are built (§20). Changed assumptions: touching non-empty selection ranges no longer merge (§4.3); history groups only `input.*` and `delete.*` transactions, a selection change seals the open group, transactions carry a `time`, and a change kept out of history drops the stored groups instead of rebasing them (§4.4); typing and deletion commands are tagged `input.*` / `delete.*` rather than `command.<id>` so they group (§10); the registry and `canUndo` / `canRedo` inputs exist at state level, with `view.exec` and context keys still in M3 (§8.3). Per-keystroke numbers are in [`../internal/m0-spike-results.md`](../internal/m0-spike-results.md).

*Revision 7 (Dec 2, 2026), after M2:* the frame loop, `GpuDevice`/`Surface` split, width table, grid layout, row table, instance streams, atlas, scrollbars, wheel scrolling and the benchmark §4.6 hooks are built, with a browser suite and a demo (§20, M2 status). Changed assumptions: the zero-allocation frame test is a sampling heap profile over 600-frame windows with a 1 KB budget per window, not a "no GC" trace assertion (§3.4); per-frame clock reads are a 16 B heap number each outside optimized code, so stage timing goes through one clock function that benchmark builds can stop (§3.4); "no limit" sentinels are the largest Smi (`0x3fffffff`), because larger int32 constants are boxed when passed to calls (§3.5); hot functions don't throw: errors are built in `@cold` helpers, because TurboFan code that inlined `TextBuffer.lineStart` (whose fall-through `throw new RangeError(`…`)` never ran) allocated on every call, and lint rule `mem/no-hot-alloc` now reports a `throw` in hot code (§3.5); a sub-line scroll uploads one scrollbar rect (≤ 40 B) and lays out no row; long lines lay out a 4,096-column horizontal window around the viewport (§5.2).

*Revision 8 (Dec 2, 2026), after M3:* the hidden textarea, IME, the native-intent baseline, `inputHooks`, context keys, `view.exec` / `view.commands`, the view-level commands, clipboard, pointer click and drag selection, and caret and selection rendering are built (§20, M3 status). Changed assumptions: with every `beforeinput` prevented, Chromium's native undo stack stays empty and Ctrl+Z / Ctrl+Y fire no `historyUndo` / `historyRedo`, so after each write the core seeds that stack with one no-op undo and one redo entry (§13.3); IME preview text is applied as real document changes annotated `Transaction.composition`, which history ignores, and is replaced on `compositionend` by one `input.type.compose` transaction (§13.2); `insertReplacementText` stays native and is reconciled by diff instead of mapping to a command (§8.3); `selectionchange` is asynchronous, so each input event first reconciles the native selection (§13.3); rect colors go through a palette `Uint32Array` by index, because a uint32 color above 2^31 passed to a call that isn't inlined is boxed (§3.5); `view.dispatch` is a bound property, because commands destructure `{state, dispatch}`; `EditorViewConfig` takes `extensions`; the core size budget is raised from 45 KB to 55 KB (§18).

*Revision 9 (Dec 2, 2026), after M4:* `@glyphpad/keys` and the demo shell with VS Code bindings are built (§20, M4 status). Changed assumptions: when-clauses read context values by name through the source's `get`, with names interned once at compile, instead of copying them into keymap-owned `Float64Array` slots, so any `{ get(name) }` (including `view.context`) works directly (§11.4); the keystroke integer is `keyId | mods << 16`, as planned, but the key is resolved before encoding, so a Latin character wins and the US key of `event.code` is the fallback (§11.2); a prefix only enters a pending sequence when some longer binding below it has a passing when-clause, so a conditional `g g` never swallows `g` while typing (§11.3); scopes resolve innermost-out by DOM bubbling plus `stopPropagation`, with one dispatcher per scope (§11.4); a change recompiles the whole keymap, not one layer, which is cold and fast at this size (§11.1); the editor adapter has no dependency on glyphpad at all, not even a type-only one, because it types the two `EditorView` members and three `InputHooks` methods it uses structurally (§11.6); the core gains `editor.toggleTabFocusMode` and the `tabFocusMode` context key for the demo's Tab binding (§12).

*Revision 10 (Dec 2, 2026), GPU extension point pulled forward from M6:* the frame graph, `renderPass` / `fullscreenPass`, the `FrameInfo` uniform block, `view.holdFrames`, per-pass CPU and GPU accounting and pass context-loss handling are built in the core, with the motion blur as a separate `@glyphpad/motion-blur` package that uses only the public API, and a demo toggle (§7.5, §20 M6). Changed assumptions: the API is exported from `glyphpad` itself, not a `glyphpad/gpu` subpath, and measures about 5.9 KB min+brotli against the planned 3 KB (§18); `enabled(frame, view)` owns the hold, because a hold taken in `update` is never released once the pass is off (the §7.5.7 example had this bug); `Texture` / `Target` are `PassTexture` / `PassTarget`; errors go to a `passerror` event and `view.passErrors`, since there is no `exceptionSink` yet; every target keeps its contents, so `persistentTarget` is the same as `target`; programs are cached per Device by source and outlive their passes; targets use linear filtering, so a tap at a half-texel offset averages two texels; `FrameInfo` times are seconds and scroll values CSS px, with velocity smoothed at τ = 50 ms; the scene is re-rendered every frame while a scene-stage pass is enabled. Deferred: `setupDevice`, the Canvas2D fallback hook, `autoDisable`, GLSL line mapping and the GPU allowance check (§7.5.5, §7.5.6).

*Revision 11 (Dec 2, 2026), after M5:* mouse, touch and multi-cursor gestures are built (§9.2–§9.4, M5 status). Changed assumptions: until M6 adds gutters, the gutter gestures act on the text area's left padding (§9.2); `mouseSelectionStyle` moves to M6 with the rest of the extension API, so gestures aren't overridable yet (§9.2); a middle-button drag is a box selection and swallows the primary-selection paste that Linux Chrome sends after it, while a plain middle-click still pastes natively (§9.2); the box geometry is remembered per `SelectionSet`, so the keyboard grows a box the mouse started and any other selection change starts a new one (§9.4); VS Code's Shift+Alt+I leaves empty cursors at the line ends, so it binds the new `addCursorsToLineEnds`, and `splitSelectionIntoLines` (which keeps the selection) is palette-only (§10); the frame graph, `renderPass` and `fullscreenPass` moved to the `glyphpad/gpu` subpath to keep the core within 55 KB, so plugins import them from there; the core is now 52.8 KB of its 55 KB budget (§7.5.1, §18).

*Revision 12 (Dec 2, 2026), after M6a:* the extension API core and the GPU items left open in Revision 10 are built (§20, M6 status). Built: `ViewPlugin` / `ViewUpdate` with error isolation through the `exceptionSink` facet, transactions dispatched during an update deferred to the end of the frame, the `updateListener`, `domEventHandlers`, `inputHandler`, `mouseSelectionStyle`, `decorations`, `gutters` / `gutter`, `renderLayer` and `styles` facets, `Decoration.mark` / `line` / `set` / `none`, gutters drawn as a second scissored text draw, `lineNumbers()` in a new `glyphpad/gutter` subpath, `setupDevice` with Device-scoped resources refcounted per pass id, the Canvas2D fallback hook, the GPU allowance check, `autoDisable`, and GLSL line mapping in dev builds (§7.5.5, §7.5.6, §7.6.6). Changed assumptions: widget, replace and block decorations move to M8 (§8.4); the pass allowance is the `passBudget` facet, exported from `glyphpad/gpu` (§7.5.6); a failed pass still fires `passerror` and records `view.passErrors`, and also reports to `exceptionSink` when one is configured (§7.5.5); `quality` lives in typed arrays so lowering it doesn't change V8 field representations in the frame loop; the core size budget is raised from 55 KB to 58 KB, because M6a takes the core to 56.76 KB and the trims measured (mangling `_` properties, moving gutter and decoration rendering into subpaths) cost readable production stacks or API shape for under 2 KB (§18). The built-ins (M6b) and the demo and API-report work (M6c) follow.

*Revision 13 (Dec 3, 2026), after M7:* syntax highlighting and font styles are built (§16, §20 M7 status). Changed assumptions: scopes are dotted names resolved by longest prefix, and a token's scope string may hold several space-separated names, of which the last one the theme resolves wins (§16); the Lezer adapter parses for at most 3 ms inside a transaction and continues on the idle clock; the TextMate worker bundles vscode-textmate and vscode-oniguruma, so neither is a peer dependency, and `meta.*` scopes are dropped from its tokens so a theme's `meta` color doesn't paint whole regions (§18); syntax folding moves to M8 with the folding UI.

## 1. Goals and non-goals

**Goals**
- 60 fps editing and scrolling on 1M-line / 100 MB files and on minified files with multi-megabyte lines (only visible cells reach the GPU).
- Keystroke-to-paint latency p95 < 8 ms on a mid-range laptop, with editor CPU ≤ 4 ms per frame in steady state and zero allocations per steady-state frame (§3).
- Multiple cursors and selections as a first-class concept, including box (column) selection.
- Full mouse interaction: click, drag-select, double- and triple-click, Alt-click to add cursors, box selection, wheel/trackpad, and scrollbars.
- A complete public command API (`selectAll`, `selectNextOccurrence`, `moveLineUp`, …) plus context keys and raw input hooks, so any engineer can build their own key bindings. The core ships none.
- A standalone, high-performance keybinding library and a demo app with a VS Code-like keymap, as separate packages.
- Rich plugin support out of the box: commands, decorations, gutters, overlays/panels, events, lifecycle, and GPU render passes and post-processing. The built-in features use the same public API.
- Pluggable syntax highlighting: Lezer first, with a TextMate adapter.
- Correct IME, clipboard, undo and screen-reader support despite rendering to a canvas.
- No framework dependency; thin optional React/Vue/Svelte wrappers.

**Non-goals**
- Collaboration or multiplayer of any kind.
- Proportional fonts, mixing font families or sizes within a document, and rich text. The document is plain text; all styling comes from the highlighter and decorations.
- Text shaping: no ligatures in v1 and no complex-script shaping (see D3).
- Right-to-left visual reordering. Text is drawn in logical order, as most terminals do; RTL characters still render.
- WebGPU backend in v1. The `Renderer` interface leaves room for one later.

## 2. Architecture overview

```
┌────────────────────── Public API: EditorState · EditorView · Commands · Extensions ──────────────────────┐
│ Model (pure, headless)          View (DOM + GL)                       Services                         │
│ ──────────────────────          ──────────────────                    ────────                         │
│ TextBuffer (piece tree)         InputController (textarea, IME, hooks) FontMetrics + GlyphAtlas         │
│ SelectionSet (multi-range)      MouseController (hit-test, gestures)   Highlighter (pluggable)          │
│ ChangeSet / Transaction         GridLayout (cells, tabs, wide chars)   CommandRegistry + ContextKeys    │
│ History (undo/redo)             Viewport + Scroller (scrollbars)       Clipboard                        │
│ Facets / StateFields            Renderer (frame graph, plugin passes)  Scheduler (rAF / idle / holds)   │
│ Decoration sets                 Gutters / Overlays / Panels / A11y     Plugin host (lifecycle, errors)  │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────┘
        ▲ inputHooks / view.exec / view.context
┌───────┴─────────────────────────┐     ┌──────────────────────────────────────────────────────────┐
│ @glyphpad/keys (standalone)     │ ◀── │ apps/demo: core + keys + VS Code keymap + palette + HUD  │
└─────────────────────────────────┘     └──────────────────────────────────────────────────────────┘
```

Data flows one way, in the style of CodeMirror 6, but split across two clocks (§3.1). On the **event clock**, `input event → command → Transaction → new immutable EditorState`, and the change is added to the **dirty set**. On the **frame clock** (requestAnimationFrame), the renderer takes the latest state snapshot and the accumulated dirty set, then notifies plugins, re-lays-out dirty rows, uploads them to the GPU and draws.

State is immutable and persistent. The view owns mutable caches, held as struct-of-arrays TypedArrays (§3.2) and keyed by document version: row layout, per-line metadata and GPU staging buffers.

## 3. Performance architecture: frame loop and data-oriented design

This is a core architectural constraint, not an optimization pass. The editor is structured like a game engine. Model updates and rendering run on separate schedules, and per-frame data lives in flat TypedArrays, not object graphs. Both choices shape every subsystem's interfaces (transactions, decorations, plugin API, renderer), so retrofitting them later would mean rewriting those interfaces. They are built in from M1.

### 3.1 Scheduling: event clock, frame clock, idle clock
Everything runs on the main thread in v1. DOM input, the textarea and IME have to live there, and a render worker would add a frame of latency (see D15). The design keeps all hot data in ArrayBuffers so rendering could move to an `OffscreenCanvas` worker later. A single page-level `FrameScheduler` owns the requestAnimationFrame callback for every editor on the page. In shared-Device mode, the budgets below apply per Device across all its Surfaces (§7.6.2).

| Clock | Triggered by | Does | Never does |
|---|---|---|---|
| **Event** | Discrete DOM events: keydown, beforeinput, composition, click, paste, focus | Runs `inputHooks`, where an attached binding layer such as `@glyphpad/keys` resolves keys, or maps a native `beforeinput` intent. Then it runs the command, dispatches a transaction (a model update in O(log n + cursors)), adds to the dirty set, calls `requestFrame()` | Layout, GPU work or DOM writes. Key-repeat or paste storms between two frames just produce several transactions |
| **Frame** | `requestAnimationFrame`, scheduled only when dirty or while an animation is running | The frame pipeline below | Parse, tokenize beyond the viewport, or any work without a budget |
| **Idle** | `scheduler.postTask({priority:'background'})` / `requestIdleCallback`, with a MessageChannel fallback | Time-sliced background work: highlighting parse, atlas warm-up beyond the viewport, max-width recompute, height-estimate correction, cache trimming, search over huge documents | Running more than 4 ms per slice. It yields early when `navigator.scheduling.isInputPending()` reports input |

**Discrete versus continuous input.** Discrete inputs (keys, clicks, paste, IME commit) dispatch immediately on the event clock. That decides `preventDefault` synchronously and keeps the textarea in sync. Continuous inputs (pointermove during a drag, wheel, autoscroll, touch pan) are only **accumulated** in event handlers: the latest pointer position and the summed scroll delta. They are **sampled once at the start of each frame** and turned into at most one selection transaction and one scroll update per frame. A 1 kHz mouse therefore never produces more than one drag transaction per frame.

**Frame pipeline** (order is fixed; one consistent snapshot per frame):

| # | Stage | Work | Target at 60 Hz |
|---|---|---|---|
| 0 | Sample | Turn accumulated continuous input into transactions and scroll; apply the blink and animation clocks | 0.1 ms |
| 1 | Drain | Take the latest `EditorState` and swap the double-buffered dirty set (dirty row ranges from all coalesced ChangeSets, decoration changes, selection flag, viewport and geometry flags) | 0.1 ms |
| 2 | View update | Call each `ViewPlugin.update(ViewUpdate)` once with all coalesced transactions; map per-line struct-of-arrays tables through the composed ChangeSet | 0.5 ms |
| 3 | Layout | Re-lay-out dirty visible rows plus newly exposed rows into the row table (§3.2) | 1.0 ms |
| 4 | Build | Resolve per-cell styles and write instance streams into CPU staging arrays | 0.5 ms |
| 5 | Rasterize | Rasterize glyphs not yet in the atlas, visible ones first, under a per-frame cap | ≤ 1.0 ms (rest spills to the next frame) |
| 6 | Upload | `bufferSubData` / `texSubImage2D` for dirty ranges only | 0.5 ms |
| 7 | Draw | Submit the few draw calls straight to the canvas. When post passes are enabled, render the scene to a target (or reuse the cached one) and run the plugin pass chain (§7.5) | 0.3 ms core + 0.5 ms plugin pass allowance |
| 8 | DOM write | Position overlays, gutter DOM markers and the textarea; apply `requestMeasure` writes | 0.5 ms |

- **Budget**: the editor's main-thread CPU is **≤ 4 ms per frame** steady state while typing or scrolling, and ≤ 8 ms worst case. That leaves headroom for the host app and the compositor at 60 Hz, and fits within 8.3 ms at 120 Hz. GPU time stays ≤ 2 ms. When a stage would overrun, the work that isn't visible spills first: overscan rows, off-screen glyph rasterization, and then decoration rows outside the viewport. Visible rows always finish in the frame.
- **Latency**: a keystroke runs its transaction in under 0.5 ms in the handler and is painted on the next frame, so key-to-photon time is about one frame. The editor never renders inside an event handler; doing so would double the work per frame.
- **Re-entrancy**: a `dispatch` called during stages 2–8, from a plugin or overlay, is queued, applied after the frame, and schedules another frame. More than 8 chained re-dispatches in one frame logs a dev-mode warning, which catches update loops.
- **Synchronous geometry between frames**: `coordsAtPos` / `posAtCoords` called from an event handler lay out just the needed rows on demand and cache them. They never touch the GPU.
- **Scroll is view state, not a transaction**: it has no history. It is applied in stage 0, so text, gutter, scrollbars and overlays always move together in the same frame.
- **On-demand loop**: when nothing is dirty and no animation is running, no frame is scheduled and CPU use is zero. Caret blink uses a 530 ms timer that requests a single frame. Drag autoscroll, smooth scroll and plugin frame holds (`view.holdFrames`, §7.5.4) keep the loop running only while they're active.
- **Instrumentation**: `view.stats` keeps a ring buffer (Float32Array) of per-stage timings for the last 240 frames. A dev overlay toggle draws them, and a `budgetexceeded` event feeds CI performance tests and host telemetry.

### 3.2 Data-oriented layout: where struct-of-arrays is used
**Rule**: data touched every frame, or in loops over thousands of items, lives in **parallel TypedArrays indexed by dense integer ids**, with free lists for reuse and geometric growth. Data that is cold, irregular, tree-shaped or touched once per transaction stays as ordinary objects.

| Data | Layout | Notes |
|---|---|---|
| **Glyph instances** (CPU staging and GPU) | Separate attribute streams, one GPU buffer per stream: `cell: Uint32Array` (col u16 \| rowSlot u16), `glyph: Uint32Array`, `fg: Uint32Array` | Separate streams mean a re-highlight uploads only `fg` (4 B/glyph), and a scroll uploads nothing but uniforms. Replaces the interleaved 12-byte record |
| **Row table** (visible rows, a few hundred slots) | Indexed by rowSlot: `line: Int32`, `from: Int32`, `version: Uint32`, `styleHash: Uint32`, `cells: Uint16`, `instStart: Uint32`, `instCount: Uint32`, `flags: Uint8` (fastPath, dirty, hasWide, wrapped) | Column maps for lines off the fast path live in one shared `Uint32Array` arena, referenced by (start, length) |
| **Per-line document metadata** (all lines, up to 10M) | A **chunked line table**: blocks of 1024 lines, each holding small parallel arrays such as `rows: Uint16` (wrap count), `fold: Uint8` bitset, `tokState: Uint32` (interned tokenizer end state), `widthCols: Uint32`, plus per-block prefix sums for row ↔ line lookups | Inserting or deleting lines shifts one block (`copyWithin` on at most 1024 entries) and splits or merges blocks, instead of a 10M-entry memmove. About 12 B/line, so 1M lines ≈ 12 MB that the GC never scans |
| **Cursors and selections** | `SelectionSet` = `anchor: Uint32Array`, `head: Uint32Array`, `goalCol: Int32Array` (−1 means none), `count`, `main` | Frozen, copy-on-write per transaction. Mapping through a ChangeSet, sorting and merging are tight loops over arrays, so 10k cursors cost well under 1 ms. Cursor and selection-rectangle instance streams are built straight from these arrays |
| **Decorations and token spans** | `RangeSet` = a two-level tree: chunks of up to 256 ranges (`from`/`to: Int32Array` relative to the chunk start, and `styleId: Uint16Array` or `scopeId: Uint16Array`), grouped into blocks of up to 64 chunks with block-relative bases and a running max of chunk ends; the set holds absolute block bases and a running max of block ends, so a cursor seeks by two binary searches. Widgets and gutter markers alone keep a cold side table of objects | Mapping shares untouched blocks (only their base changes, in the small top-level arrays), shares untouched chunks inside a touched block, and rewrites only touched chunks: an edit allocates O(blocks + 64 + touched ranges). Measured at 1M ranges: 0.13 ms per single edit, 61 of 62 blocks shared (§22 D16). Ranges mapped with mixed assoc can reorder inside a replaced span, so each run of touched chunks is stable-sorted before it is rebuilt. Scope strings are interned; the theme is one `Uint32Array` from scopeId to styleId, so switching themes rebuilds a single table |
| **Style table** | `fg`, `bg: Uint32Array`, `flags: Uint8Array` (bold, italic, underline kind, strike), indexed by interned `styleId` | Stage 4 merges token and decoration chunk cursors into reusable per-cell scratch arrays (`fg`, `bg`, `flags`) for each visible row |
| **Glyph atlas table** | `page: Uint8`, `x`, `y: Uint16`, `w`, `h: Uint8`, `bearingX`, `bearingY: Int8`, `cells: Uint8`, indexed by glyphIndex and mirrored into an RGBA16UI data texture for the shader | ASCII fast path: an `Int32Array` lookup at `[style × 128 + code]`. Other graphemes go through `Map<string, number>`, which is cold after warm-up |
| **Overview ruler, gutter numbers, indent guides** | Parallel arrays built per frame from facet contributions | Built into reused buffers |

**Where struct-of-arrays isn't worth it:**
- **Text buffer (piece tree)**: tree-shaped, persistent through path copying, and touched O(log n) per edit, not per frame. Object nodes keep it simple. Text stays in JS strings, chunked at 64 KB.
- **ChangeSet**: small and transient. A flat numeric array plus an array of inserted strings is enough.
- **Syntax trees**: Lezer already stores trees in compact typed-array buffers internally; the editor doesn't wrap them.
- **History entries, facets and config, commands, plugin instances, DOM overlays, widget objects**: cold paths where clarity wins. (The separate keybinding library applies the same struct-of-arrays approach to its own matching tables, §11.5.)

### 3.3 How plugins read and write struct-of-arrays data
Plugins never receive mutable references to core arrays, which keeps the layout an internal detail that can still change.
- **Reading, with borrowed views**: `ViewUpdate` exposes typed accessors, for example `u.rows.count`, `u.rows.line(i)`, `u.rows.y(i)`, `u.selection.anchor(i)`, and `forEachVisibleRow((line, from, to, y) => …)`. For bulk reads it offers `u.selection.anchors(): ReadonlyUint32Array`, a `subarray` view typed as read-only in TypeScript. Views are **borrowed for the current update call only** (MEM-4), typed read-only (MEM-5), and checked in dev builds for mutation and retention at zero production cost (MEM-6).
- **Writing, through numeric builders**: plugins don't poke arrays. They write through allocation-free builders.
  - `const s = view.styles.intern({ color: '#e5c07b', fontStyle: 'italic' })` runs once at plugin creation and returns a `styleId`.
  - `const b = new RangeSetBuilder(); b.add(from, to, s); b.finish()` writes straight into struct-of-arrays chunks. The object API (`Decoration.mark({ style })`) is still available for convenience and is converted when the set is built; the docs flag it as the slower path.
  - `SelectionBuilder.add(anchor, head)` builds selections for transactions; `GutterMarkerBuilder.add(line, markerId)` builds gutter markers.
- **Plugin-owned per-line columns**: `const sev = view.lineData.defineColumn('lint.severity', Uint8Array)` adds a column to the chunked line table. The core shifts it through every line insert and delete, so plugin per-line data stays aligned without the plugin writing mapping code. Reads and writes go through `sev.get(line)` / `sev.set(line, v)`, or `sev.setRange(from, values)` for bulk updates. The column is dropped when the plugin is destroyed. It is view-side cache data; anything that must survive undo belongs in a `StateField`.
- **Custom rendering** comes in two tiers:
  - `renderLayer.of({ schema: 'rect', build(rows, out) })` fills a fixed rectangle stream (`x`, `y`, `w`, `h`, `rgba`, all row-relative) for color blocks or heatmaps with no shader code.
  - For custom shaders, scene passes and post-processing, plugins use the GPU extension point (§7.5).
- **Validation**: dev builds bounds-check ids, columns and builder input; production builds skip the checks.

### 3.4 GC pressure and GPU upload
- **Zero allocations in a steady-state frame** (MEM-2, §3.5). This is achieved with preallocated scratch arrays that grow geometrically, pooled row slots, index loops instead of iterators, closures or `map` in hot paths, and interned ids instead of strings. It is enforced by a CI browser test that scrolls 600 frames per window under the sampling heap profiler (64 B interval) and fails unless a window attributes under 1 KB to the library. One heap number per frame would be 9.6 KB per window. Before measuring, the test compiles every library function the editor reaches with TurboFan (`%OptimizeFunctionOnNextCall`, so the browser runs with `--allow-natives-syntax`): left alone, V8 reaches its top tier for once-per-frame functions after thousands of frames, at a different point in every run, and an allocation that exists only in optimized code made the test flaky. The budget covers small one-off samples (V8 at interrupt checks, the harness reading `scrollTop`). Stage timing is off in that test: each `performance.now()` read outside optimized code returns a fresh 16 B heap number, so benchmark builds can stop the clock. Caret blink joins the test in M3.
- **Bounded allocation per transaction.** The immutable model allocates O(changed tree nodes + cursor count) per edit. The target is under 10 KB per keystroke and no major GC during a scripted 5-minute typing session. Struct-of-arrays metadata adds nothing here, because TypedArray backing stores aren't scanned by the GC: 1M lines of metadata cost the collector about the same as 1 line.
- **Upload.** CPU staging arrays mirror GPU buffers one to one per attribute stream. Dirty row slots are tracked as an interval list, and adjacent intervals are merged (bridging gaps of 64 instances or fewer) into one `bufferSubData` per stream per run. What each kind of change uploads:
  - **Highlight change**: only `fg`.
  - **Selection change**: only the selection and cursor streams.
  - **Scroll**: uniforms only.
  - **Line insert or delete**: the row-offset texture plus the edited rows.
  - **Theme change or zoom**: a full re-upload, with `bufferData` orphaning so the driver doesn't stall on in-flight buffers.
- **Typical per-frame traffic** while typing is a few KB; even a full-screen re-highlight of 200 × 300 cells is about 240 KB of `fg` data.

### 3.5 Memory discipline (normative coding rules)
These rules bind all three packages (`glyphpad`, `@glyphpad/keys`, `apps/demo`). Other sections cite them as **MEM-n**.

**Path classes**
- **Hot**: per-frame code (stages 0–8, plugin `update`, render-pass `update` and `render`); per-input-event code before a transaction exists (hook dispatch, key matching, intent mapping); and loops per row, cell, glyph, range or cursor.
- **Warm**: per-transaction code. Allocation must be bounded by O(changes + cursors).
- **Cold**: setup, configuration, rare user actions (open palette, open file), and dev tooling.

**Rules**
- **MEM-1 Primitives first.** Hot data is numbers, interned integer ids, or TypedArrays (§3.2). Hot paths never take strings apart or build them; ids are interned at cold time.
- **MEM-2 No allocation on hot paths.** Hot paths contain no object or array literals, closures, spread or rest, `bind`, template or concatenated strings, iterators (`for…of` over non-arrays, generators), or allocating array methods (`map`, `filter`, `slice`, `concat`, `forEach` with an inline closure). They use index loops and hoisted callbacks.
  - *Found in M2 and M3:* a double, or an integer outside the Smi range (such as a uint32 color above 2^31), passed to a call V8 doesn't inline is boxed, which is 16 B per call. Hot code passes small integers, for example palette indexes into a `Uint32Array` instead of colors.
- **MEM-3 One reused instance per kind.** Every value the core hands to plugins on a hot or warm path is a **single long-lived instance**, refilled before each delivery:
  - `FrameInfo`, `ViewUpdate` and pass `io`;
  - `KeyInfo` and `CompositionInfo`, and every `view.on(...)` payload (one object per event kind);
  - row, selection and line accessors, `coordsAtPos` results, and the keys library's `MatchInfo` / `PendingChord`.
- **MEM-4 Borrowed, never retained.** Reused values are valid only until the callback returns, or until the next call for query results. The TSDoc tag `@borrowed` marks them. To keep data, a plugin copies the primitives it needs, or passes an `out` parameter (MEM-7).
- **MEM-5 Readonly at the type level.** Every value passed to plugins is typed deeply read-only: `Readonly<T>` / `ReadonlyArray<T>`, and the package's `ReadonlyUint32Array` / `ReadonlyFloat32Array` / … types (typed arrays without `set`, `fill`, `copyWithin`, `sort` or `reverse`, and with a readonly index signature). Vector fields such as `FrameInfo.scrollVelocity` are readonly typed-array views, not `{x, y}` objects.
- **MEM-6 Dev catches mutation and retention; production pays nothing.**
  - **Objects**: dev builds wrap each reused object in a read-only **Proxy**. Its `set` / `defineProperty` / `deleteProperty` traps throw an error naming the plugin, and every access checks a generation counter, so a value used after it was borrowed throws `StaleBorrowError`. `Object.freeze` can't be used, because the core must refill the same instance.
  - **Typed-array views**: Proxies are slow and break built-ins, so dev builds hand out a **fresh copy** and compare it to the source when the callback returns. A mismatch reports the mutating plugin.
  - **Production**: all of this sits behind `if (__DEV__)`, which the build replaces with `false` and dead-code-eliminates. Production passes the raw internal instance, with no wrapper, copy or check. A bundle test (below) verifies this.
  - **Static data** created once, such as precompiled binding `args` and theme tables, is `Object.freeze`d in both builds. That is a one-time cold cost.
- **MEM-7 Caller-provided outputs.** Query APIs that return structured data take an optional `out` argument, or return the borrowed shared instance (MEM-3/4). Convenience methods that allocate (for example `selectionToJSON()` or `lineAt()`) are documented as cold-path, and lint flags them inside hot code.
- **MEM-8 Pools for unavoidable objects** (rules below). An allocation isn't "unavoidable" until MEM-1 to MEM-7 have been tried.
- **MEM-9 Browser-allocated objects are tolerated**: `KeyboardEvent`, `PointerEvent` and Promises from async clipboard calls. They are never wrapped or copied on hot paths.

**Pools (MEM-8)**

| Pooled type | Kind | Initial size | Growth and trim | Cap |
|---|---|---|---|---|
| Row slots and instance-buffer slab ranges | Long-lived, generational integer handles | Visible rows × 2 (overscan) | ×1.5 on demand; trimmed at idle to 1.25 × the 10-second high-water mark | 4 × visible rows |
| Frame scratch (per-cell style arrays, column-map arena blocks, sort buffers) | **Frame arena**: bump allocator, reset at the end of each frame | Longest visible row × rows | Doubles on overflow (then logged in dev) | 16 MB |
| ArrayBuffer size classes (line-table blocks, RangeSet chunk buffers owned by mutable view-side tables, transient copies) | Long-lived, power-of-two classes from 1 KB to 4 MB | 0 (lazy) | Keeps up to 4 free buffers per class; trimmed at idle | 32 MB retained |
| DOM nodes for gutter markers, widgets and tooltips (per `toDOM` class) | Long-lived; `WidgetType.reset(dom)` resets a node for reuse | 0 | Grows to visible count; trimmed at idle | 2 × visible count per class |
| Render targets (scene target, ping-pong targets, pass `ctx.target`) | Long-lived, keyed by size and format | 0 | Allocated on demand; released 2 s after the last use | 4 targets |
| Glyph atlas slots | Free list per page | Pages × slots | LRU eviction (§6.2) | 4 pages |
| Builders (`RangeSetBuilder`, `SelectionBuilder`, `GutterMarkerBuilder`) | Long-lived; `finish()` returns the builder's scratch to the pool | 4 each | ×2 | 64 each |

- **Acquire and release**:
  - (1) Pools hand out **generational integer handles** (index | generation << 24) wherever possible, not object references.
  - (2) Whoever acquires a handle releases it **exactly once**; double release throws in dev.
  - (3) Frame-arena memory needs no release and is invalid after the frame.
  - (4) Plugins never touch core pools directly. They use builders, `ctx.*` resources and `lineData` columns, and those are released automatically when the plugin is destroyed (§8.2, §7.5.5).
  - (5) A released object is never read again. Generation checks catch stale handles.
- **Leak detection (dev builds)**:
  - Each pool tracks outstanding handles per owner (core subsystem or plugin id). It samples acquire stacks (1 in 16 acquisitions, by default).
  - When a plugin is destroyed, any handle still outstanding for it raises `PoolLeakError` with the sampled stack.
  - A frame that ends with arena overflow, or with growth on a hot path, logs a warning.
  - In dev builds, released objects are poisoned: numeric fields are set to `NaN`, and DOM nodes are detached and flagged.
  - `view.stats.pools` exposes live, free and high-water counts for each pool, and the demo HUD displays them.

**API allocation audit** (fixes applied throughout this document)

| API | Before | After |
|---|---|---|
| `view.getSelections()` | New array of `{anchor, head}` objects | `view.selection`: a borrowed accessor (`count`, `main`, `anchor(i)`, `head(i)`, `anchors(): ReadonlyUint32Array`). `getSelections(out: SelectionBuilder \| { anchors: Uint32Array; heads: Uint32Array })` fills caller storage. `selectionToJSON()` is the cold-path convenience |
| `view.setSelections([...])` | Object array (warm; still accepted) | Also `setSelectionsFrom(anchors, heads, count)` and `SelectionBuilder` for hot callers (multi-cursor plugins, vim) |
| `coordsAtPos(pos)` | New rect each call | Returns the borrowed shared `Readonly<Rect>`, or fills `out?: Rect` |
| `doc.lineAt(offset)` | New `Line` object | Primitive APIs `lineNumberAt(offset)`, `lineStart(n)`, `lineEnd(n)`, `lineLength(n)`; `lineAt` is kept for cold use (MEM-7) |
| RangeSet iteration | Iterator yielding `{from, to, value}` | A reused `RangeCursor` (`next(): boolean`, `from`, `to`, `valueId`) obtained with `set.cursor(from, out?)` |
| Gutter `lineMarker(view, line)` | `line` object per row | `lineMarker(view, lineNumber, lineFrom)` with primitives, returning a marker id |
| `forEachVisibleRow(cb)` | Invited inline closures per frame | Kept, with docs and lint asking for a hoisted callback; the index API (`u.rows.count`, `u.rows.line(i)`) is preferred |
| `ViewUpdate`, `FrameInfo`, pass `io` | Implied fresh objects | One instance per view, refilled each frame (MEM-3); `u.transactions` is a reused `ReadonlyArray` |
| `inputHooks.keydown(event, view)` | Callers re-derive modifiers and keys | Plus a borrowed `KeyInfo` (`keystroke` int, `code`/`key` ids, modifier bits, `repeat`, `composing`) |
| `inputHooks.composition({ phase, data })` | New object per event | Borrowed `CompositionInfo` (`phase` enum int, `data` string from the browser event) |
| `view.on(...)` payloads (`budgetexceeded`, `scroll`, …) | New object per event | One payload object per event kind, refilled before each dispatch |
| Command args (`view.exec(id, args)`) | Literal object per call | Bindings precompile `args` once and freeze them (MEM-6). `view.commands.resolve(id)` gives a numeric handle for `exec(handle, args)`, so hot callers skip the string lookup. Commands must treat args as `Readonly` and never retain them |
| Keys `run(command, args, event)` | Unspecified | `command` is the interned id string from the binding, `args` is the precompiled frozen object, and `event` is the browser event, so nothing is allocated per match. A borrowed `MatchInfo` (binding index, layer, scope) is available as a fourth argument |
| Keys `onPending(prefix)` | Prefix as string or array | Borrowed `PendingChord` (`length`, `keystroke(i)`); `format()` builds the display string only when called (cold) |
| Keys `lookup(command)` | New array per call | Memoized `ReadonlyArray` per command, invalidated when bindings change |
| Keys `explain(event)` / `conflicts()` | Allocating | Allowed: dev tooling, cold path |
| Highlighter `tokens()` iterator | Yields objects | Convenience only; built-in adapters use `TokenSink` (§16) |

**Enforcement**
- **Lint**: **oxlint** (chosen over ESLint for speed) runs in CI on all packages with an internal JS plugin, `lint-plugin-glyphpad-mem` (`tools/lint-plugin-glyphpad-mem`, ESLint-compatible plugin API loaded through oxlint `jsPlugins`), under `--deny-warnings`. Statements inside `if (__DEV__)` blocks, throw arguments and lines carrying `// mem-allow: <reason>` are exempt.
  - `mem/no-hot-alloc` applies MEM-2 to functions tagged `/** @hot */` and to whole hot directories (`core/src/frame/**`, `core/src/render/**`, `core/src/layout/**`, `keys/src/match/**`), with an explicit allow-list comment for justified exceptions.
  - `mem/no-cold-api-in-hot` flags `lineAt`, `selectionToJSON` and object `Decoration.*` builders inside hot code.
  - `mem/readonly-plugin-surface` checks that exported callback parameter types are deeply readonly; it is backed by `expect-type` tests such as `IsDeepReadonly<FrameInfo>`.
  - The demo app applies the same rules to its HUD and pass code.
- **Tests** (§19):
  - Zero-allocation suites cover frames, keystrokes through `@glyphpad/keys` to `view.exec` (excluding the bounded transaction), and pass rendering.
  - **Identity tests** check that `FrameInfo`, `ViewUpdate` and event payloads are the same object across deliveries.
  - Dev mutation and stale-borrow tests check that mutating a payload, writing to a typed-array view, or using a value after its callback throws or reports.
  - Pool tests check that every owner has zero outstanding handles after plugin destroy and `view.destroy()`, and that double release throws.
- **Production bundle test**: the minified production builds contain no `Proxy` construction, `StaleBorrowError`, generation-check or pool-stack code (`scripts/check-prod-bundle.mjs`, which also asserts the development bundle *does* contain them). Two constraints keep this true: dev-only code lives in module-level functions called from `if (__DEV__)`, because bundlers can't tree-shake unused class methods; and the dev error classes are defined as `__DEV__ ? class StaleBorrowError extends Error {…} : Error`, so production code throws plain `Error`s.
- **Dev borrow Proxy**: one Proxy per (value, owner) is cached and reused, so identity holds across deliveries (MEM-3); staleness is checked against the slot's active owner on every access. Typed arrays handed out in dev are copies compared on release. `Readonly*TypedArray` types also drop `buffer`, so a borrowed view can't reach its backing store. A benchmark shows dev-check code paths compiled out, with production frame time equal to a build that has the checks stripped by hand, within noise.

## 4. Document model

### 4.1 Text storage: piece tree (recommended)
- A **piece table indexed by a balanced tree**, as in VS Code: a read-only original buffer plus append-only add buffers chunked at 64 KB. Nodes aggregate `length` and `lineFeedCount`, so offset ↔ (line, column) and line-start lookups are O(log n).
- **Path copying** makes the tree persistent: each `EditorState` holds an immutable root. This makes undo, highlighting against a stable version in the background, and cheap diffing straightforward.
- Positions are **UTF-16 code-unit offsets**, matching JS strings and the textarea. **Line numbers are 0-based** everywhere (`lineNumberAt`, `lineStart(n)`, `line(n)`, selections' line queries); this deliberately differs from CM6's 1-based lines, and the docs call it out for people porting CM6 code. Cursor movement and deletion use grapheme boundaries (`Intl.Segmenter`, with an ASCII fast path).
- Line endings are normalized to `\n` internally; the original EOL style is kept for serialization.
- The alternative was a rope (CM6 `Text`-style); D1 chose the piece tree with data (§22).
- **Typing fast path**: inserting where the add buffer's tail piece ends grows that one leaf with a single root-to-leaf path copy (about 200 B per keystroke). Large multi-range edits (≥ 32 changes, when cheaper than per-change path copies) rebuild the tree in one O(pieces + changes) pass via `replaceRanges`.

```ts
interface TextBuffer {
  readonly length: number;
  readonly lineCount: number;
  sliceString(from: number, to: number): string;
  lineNumberAt(offset: number): number;   // primitive, hot-path safe (MEM-1)
  lineStart(n: number): number;
  lineEnd(n: number): number;
  lineLength(n: number): number;
  lineAt(offset: number): Line;           // allocates { number, from, to, text }; cold-path convenience (MEM-7)
  line(n: number): Line;                  // likewise
  replace(from: number, to: number, text: string): TextBuffer; // new persistent version
  iterRange(from: number, to: number): Iterable<string>;      // chunked, no huge strings
}
```

### 4.2 Changes and transactions
- `ChangeSet`: a sorted list of `(from, to, insert)` against a base length. It supports `compose`, `invert` and `map(pos, assoc)`, and is used to map selections, decorations and undo history.
- `Transaction { changes, selection?, effects[], annotations }`. Annotations carry `userEvent` values such as `'input.type'`, `'delete.backward'`, `'paste'`, `'select.pointer'` or `'command.moveLineUp'`, plus `scrollIntoView`.
- A multi-cursor edit is **one ChangeSet**, which means one undo step and one layout invalidation.
- **Transaction filters and extenders** (§8) let plugins veto, rewrite or augment transactions, for example for read-only ranges or auto-closing brackets.

### 4.3 Selections (multiple cursors)
- `SelectionSet` is stored as struct-of-arrays (`anchor`, `head`, `goalCol` TypedArrays plus `count` and `main`; §3.2). Ranges stay sorted and are merged after every transaction when they overlap, or when they touch and one of them is a cursor. Touching non-empty ranges stay separate, as in VS Code and CM6, so Select All Occurrences on `a.a.` yields two ranges. A `ranges` getter builds `SelectionRange` objects lazily for convenience on cold paths.
- `SelectionRange { anchor, head, goalColumn? }`. `goalColumn` is a **visual cell column**, so vertical movement holds its column across tabs and wide characters.
- Commands are written per range and lifted to the whole set (§10). Mapping through changes uses an `assoc` bias so cursors at an insertion point move correctly.

### 4.4 History (undo/redo)
- Each entry is `{changes, inverted, selectionBefore, selectionAfter}`.
- **Grouping**: consecutive transactions merge when they share a `userEvent` type, arrive within 500 ms and touch adjacent positions. An IME composition is one group, a multi-cursor edit is one group, and each command is one group.
- `undoSelection` / `redoSelection` step through selection-only history (bound to Mod-U in the demo keymap, as in VS Code).
- Depth is configurable (default 200 groups). An `isolateHistory` annotation forces a group boundary.
- *Implementation (M1b):* history is a `StateField` (`history({depth, groupDelay})`).
  - **Grouping keys:** "userEvent type" means the first segment, and only `input` and `delete` merge. `command.*` and unlabelled transactions are always their own group.
  - **Merge rules:** adjacency means the new changes touch the previous transaction's changed ranges, and an explicit selection change seals the open group.
  - **Time:** time comes from `Transaction.time`. The caller can set it and it defaults to `Date.now()`. Views pass their frame clock, which is the hook for the benchmark plan's test clock.
  - **Changes outside history:** a transaction annotated `addToHistory: false` drops the stored groups, because rebasing them over foreign changes isn't supported without collaboration (§1).
  - **Selection history:** the stack holds up to 100 entries and is mapped through document changes lazily, at the next selection event, so keystrokes don't map it.
  - **Stack trimming:** stacks are persistent lists with a reachable size, and entries past the depth are trimmed once every 32 pushes.

## 5. Grid layout (monospace)

Monospace text removes proportional layout, shaping and per-run measurement. A position is a **(row, cell column)** pair, and pixel coordinates follow arithmetically from it.

### 5.1 Font metrics
- Measured once per (font, size, DPR) with `measureText`: `cellWidth`, `ascent`, `descent`, and `lineHeight` (configurable, default 1.4 × size), snapped to device pixels so cells align exactly with the pixel grid.
- **Baseline from the DOM**: the baseline is measured with a zero-height inline-block probe in a hidden line box of the configured font and line height. The half-leading formula from font metrics was 1 device px off the DOM in 10 of 12 size/DPR combinations in the M0 spike.
- **Consequence of snapping**: the grid is up to ±0.5 device px per column wider or narrower than DOM text (for example 8 px cells for a 7.8 px advance at 13 px, DPR 1: 16 px wider over 80 columns). Overlays, the textarea and hit testing must use the editor's cell geometry, never DOM text measurement. Glyph rendering is unaffected (§22 D2).
- **Ligatures**: fonts such as JetBrains Mono enable programming ligatures by default; the atlas rasterizes single graphemes, so the grid never shows them (D3). Any DOM text that must match the grid sets `font-variant-ligatures: none`.
- **Monospace check**: compare advances of a probe set (`i`, `M`, `0`, `_`, `W`). If they differ, warn and still lay out on the grid using the `M` advance.

### 5.2 Cell widths within a line
For each grapheme in a line:
- **1 cell**: the normal case. Lines that are pure printable ASCII without tabs take a fast path where column = offset − lineStart.
- **2 cells**: East Asian Wide/Fullwidth characters and emoji presentation sequences. Width comes from a compact table generated from Unicode data (about 3 KB).
- **0 cells**: combining marks and zero-width joiners inside a grapheme are drawn with their base character.
- **Tab**: advances to the next `tabSize` stop.
- **Control and invisible characters** (NUL, U+200B, BOM, bidi controls): drawn as visible placeholder glyphs with a decoration class, which matters for security review of code (Trojan Source).
- When a line is not on the fast path, its layout caches an offset ↔ column map in the row table's shared `Uint32Array` arena (§3.2), built lazily for visible rows only.

### 5.3 Vertical and horizontal geometry
- **No wrapping (default):** `y = visualRow × lineHeight`, where visualRow = line − folded lines above (from a fold map). Lookups are O(1) or O(log n).
- **Soft wrap (optional):** wrap at `min(wrapColumn, viewportColumns)` on word boundaries with a configurable hanging indent. Rows per line are stored in the chunked per-line struct-of-arrays table with per-block prefix sums (§3.2), giving O(log n) `row ↔ line` lookups. Unmeasured lines are estimated as `ceil(length / columns)` and corrected when laid out, with scroll anchoring so the view doesn't jump.
- **Horizontal:** `x = gutterWidth + col × cellWidth − scrollLeft`. Very long lines (over about 4k columns) are **virtualized horizontally**: only the visible column window is laid out and uploaded, so a 5 MB minified line costs the same as a short one.
- Content width uses a lazily maintained maximum line width in columns, updated on edits and recomputed fully at idle.

## 6. Fonts and glyph atlas

### 6.1 One family, up to four styles
- The editor uses one monospace **family**, configured as a CSS font stack such as `"JetBrains Mono", "Fira Code", monospace`. Any font the browser can use works: a web font loaded with `FontFace`/`document.fonts`, or a system font. **No font file parsing.**
- **Supporting styles beyond regular is worth it** and cheap: themes conventionally use **bold** for keywords and *italic* for comments and parameters. The editor supports four styles: regular, bold, italic and bold-italic. Variants must share the regular face's cell width (a check warns otherwise). Italic glyphs may overhang into the next cell, which the atlas handles with padded glyph bounds. When a variant is missing, the browser synthesizes it (faux bold/oblique) during rasterization.
- Multiple *families* per document are **not** supported. Glyphs missing from the primary font, such as CJK or emoji, come through normal CSS font-stack fallback and are scaled or centered to fit 1 or 2 cells.

### 6.2 Bitmap atlas at exact size (replaces MSDF)
On a grid with one size per editor, distance fields buy little and cost sharpness. Each glyph is **rasterized at its exact pixel size × DPR** with an `OffscreenCanvas` 2D `fillText`, which looks as crisp as native text and handles fallback fonts and color emoji for free.
- **Glyph cache key**: `(grapheme cluster string, style 0–3)` maps to a glyphIndex in the struct-of-arrays glyph table (`page, x, y, w, h, bearingX, bearingY, cells`; §3.2). Keying on the grapheme string, not a glyph ID, is what removes the need for font parsing or shaping.
- **Pages**: a `TEXTURE_2D_ARRAY` of 2048² layers. Monochrome glyphs use an R8 alpha page; color emoji use an RGBA8 page. Packing is a shelf allocator over cell-aligned slots, since nearly all glyphs are 1 or 2 cells wide.
- **Warm-up**: printable ASCII in all four styles (about 380 glyphs) is rasterized at init in under 5 ms (measured 4–7 ms in headless Chrome on a container CPU). The atlas is uploaded with `texSubImage2D` straight from the `OffscreenCanvas`; a `getImageData` readback cost another 5–14 ms in the spike and is never used on this path. Other glyphs are rasterized on first sight, in frame stage 5 under a per-frame cap (§3.1). Rasterization happens on the main thread, because fonts loaded in the document aren't reliably available to workers.
- **Invalidation**: when font size (zoom), DPR or font family changes, the atlas is rebuilt lazily as visible rows request glyphs. LRU eviction kicks in at a configurable page cap (default 4 pages).
- **Shader**: alpha-mask sampling, blending in linear space with a small contrast/gamma adjustment for light-on-dark versus dark-on-light (the M0 spike measured unadjusted atlas text at 95–97% of DOM ink, dark on light), and grayscale AA (subpixel LCD AA isn't reliable on canvas). The minimap, if added, uses a separate tiny-scale atlas.

## 7. Rendering pipeline (WebGL2)

### 7.1 Passes (one canvas, one context, a few draw calls)
1. Backgrounds: editor background, active-line highlight, selection rectangles (with rounded corners and joined multi-line shapes), and decoration backgrounds. All are instanced rectangles, and runs of identical cells are merged into one rectangle.
2. **Text**: instanced glyph quads, one draw call per atlas page.
3. Underlines, squiggles, strikethrough and indent guides: instanced, with squiggles drawn procedurally in the shader.
4. Cursors: instanced; line, block or underline style. Blinking is a time uniform, so it needs no uploads.
5. Gutters (§8.5): drawn in the same passes inside a scissor rectangle; DOM gutter markers are layered on top when a plugin asks for them.
6. Scrollbars and overview ruler (§9.6): instanced rectangles.

### 7.2 Instance layout (12 bytes per glyph, as three attribute streams)
```
stream cell   Uint32  col (u16, horizontal scroll is a uniform) | rowSlot (u16, index into row-offset texture)
stream glyph  Uint32  index into the glyph table texture (atlas rect + bearings)
stream fg     Uint32  resolved foreground RGBA
```
The grid makes positions integers, so instances are about 3× smaller than free-form glyph quads. Each stream is its own non-interleaved GPU buffer (struct-of-arrays, §3.2), so a change uploads only the streams it touches. Style flags (underline etc.) are drawn in separate decoration passes.

### 7.3 Dirty-region updates
- GPU memory is split into **row slots** in one large instance buffer, managed by a slab allocator with size classes. Each visible row owns one slot.
- Each frame (stage 1, §3.1), the dirty rows are the union, across all transactions coalesced since the last frame, of the changed lines from the ChangeSet, the range the highlighter invalidated, and rows whose decorations changed. Only those rows are re-laid-out and re-uploaded, with merged `bufferSubData` runs per stream (§3.4).
- Scrolling recycles slots. Inserting or deleting lines updates only the **row-offset table**; glyph data stays put.
- Selection and cursor changes touch only their own small instance buffers.
- The whole canvas is redrawn on any frame that has changes, which is cheap. The optimization is in data upload, where the cost actually lies. Frame scheduling and budgets are defined in §3.1.

### 7.4 Robustness
- On `webglcontextlost` / `webglcontextrestored`, all GPU state is rebuilt from the CPU-side layout and glyph caches. Loss is per Device, so in shared mode it affects several editors at once (§7.6.4).
- A DPR change re-measures fonts and rebuilds the atlas.
- **Canvas2D fallback renderer** behind the same `Renderer` interface. The grid makes it simple: it `drawImage`s from the same atlas canvas. Plugin GPU passes don't run on it (§7.5.6).

### 7.5 GPU extension point: plugin render passes and post-processing
Plugins can add custom-shader passes inside the scene and full-screen post-processing over it. Examples include motion blur while scrolling, CRT or glow effects, a GPU minimap, heatmaps, and transition effects.

#### 7.5.1 Frame graph and the zero-overhead default
The renderer builds a small **frame graph**. It is recompiled only when the set of *enabled* passes changes, never every frame.

```
scene layer:   backgrounds → [scene:afterBackground] → text → [scene:afterText] → decorations → cursors → [scene:overlay]
post chain:    scene texture → post pass 1 → post pass 2 → … → canvas
chrome layer:  scrollbars + overview ruler (drawn after post unless a pass sets includeChrome)
```

- **No post pass enabled, which is the default**: the scene renders **straight to the default framebuffer**, exactly as in §7.1. No offscreen target is allocated and there are no extra blits or state changes. The only cost is one boolean check per frame. Scene-stage passes (`scene:*`) draw into whatever target is current, so they also add no offscreen cost.
- **One or more post passes enabled**: the scene layer renders into an offscreen **scene target** (RGBA8, premultiplied, canvas size × DPR). The post chain ping-pongs between two pooled targets, and the last enabled pass writes to the canvas. The chrome layer draws afterwards, so effects don't smear the scrollbars.
- **Scene caching**: while post passes animate but the content is unchanged (for example blur fading out after the scroll stops), the cached scene texture is reused and only the post chain runs. *As built:* any dirty flag, dirty row, rasterized glyph, atlas upload or context restore invalidates it, and so does an enabled scene-stage pass, every frame, because the core can't know what that pass draws.
- **Memory**: a 4K canvas needs about 33 MB per target, so 66 MB for the scene target plus one ping-pong target (the second is allocated only for chains of two or more passes). Targets are released 2 s after the last post pass is disabled, so a toggled effect doesn't thrash allocation. *As built:* targets are RGBA8 with linear filtering; at 4000×2410 (2000×1205 CSS at DPR 2) one target is 38.6 MB, which is all the motion blur needs. `view.stats.gpuMemory` reports the total.
- **Packaging** *(as built, Revision 11)*: the frame graph, the `renderPass` facet and `fullscreenPass` are in the `glyphpad/gpu` subpath. Importing it installs the graph into the core through `installFrameGraph`, and it reaches the core only through the main entry, so a page has one copy of the core. Without the subpath the view never builds a graph, so the default path is unchanged. The pass types (`RenderPassSpec`, `PassContext`, `FrameInfo` and the rest), `view.holdFrames`, the `passerror` event and the stage hooks in `device.render` stay in the core, and the types are re-exported from `glyphpad/gpu`.

#### 7.5.2 API
```ts
import { renderPass, fullscreenPass } from 'glyphpad/gpu';

renderPass.of({
  id: 'myPass',
  stage: 'post',              // 'scene:afterBackground' | 'scene:afterText' | 'scene:overlay' | 'post'
  order: 0,                   // within the stage; ties broken by extension precedence (Prec), then registration
  region: 'text',             // 'text' (text area + gutter) | 'all'; outside the region the input passes through
  includeChrome: false,       // post only: also process scrollbars/overview ruler
  setup(ctx: PassContext) {}, // create programs, buffers, targets; re-run after context restore
  enabled(frame: FrameInfo, view): boolean { return true }, // cheap per-frame gate, called in frame stage 7; may take or release holds
  render(ctx, frame, io: Readonly<{ input: PassTexture; scene: PassTexture; output: PassTarget | null; viewport: Int32Array }>) {}, // io reused per pass (MEM-3); output null is the canvas
  resize?(ctx, frame) {},     // canvas size or DPR changed (targets made via ctx are resized automatically)
  dispose?(ctx) {},           // extra cleanup; ctx-created resources are freed automatically
});

fullscreenPass({ id, stage: 'post', fragment: glsl, uniforms: { uFoo: new Float32Array(2) },
                 update(frame, uniforms, view) {}, enabled(frame, view) {}, dispose(ctx) {} }); // helper for the common case
```
- **`PassContext`** owns and tracks every resource a pass creates:
  - `ctx.program(vs, fs)` compiles asynchronously via `KHR_parallel_shader_compile` where available; a pass stays disabled until its program links, so compiling never stalls a frame.
  - `ctx.buffer()` and `ctx.texture(desc)` create GPU buffers and textures.
  - `ctx.target({ scale = 1, format })` creates a render target sized relative to the canvas and resized automatically.
  - `ctx.persistentTarget()` creates a target whose contents survive between frames, for feedback effects. *As built:* every target keeps its contents, so this is the same as `ctx.target`.
  - `ctx.caps` reports available extensions (float targets, timer queries).
  - `ctx.gl` gives raw WebGL2 access for advanced passes.
  - *As built:* `ctx.program` returns a `PassProgram` with a `ready` flag and a cached `uniform(name)` lookup. Programs are cached per Device by source, so two editors share one, and they stay cached after the pass goes away. `ctx.restored` is true in the `setup` that follows a context restore.
- **GL state contract**: a pass may change any GL state but must draw only into `io.output` and must not bind the default framebuffer. After each plugin pass the renderer invalidates its state cache and re-applies the state it needs, which costs a few µs.
- **Shader prelude**: GLSL sources can `#include <glyphpad/frame>` to get the `GlyphpadFrame` uniform block (§7.5.3), which is bound to UBO binding 0 and shared by all passes. Input textures are bound as `uInput` and `uScene`.

#### 7.5.3 Per-frame uniforms (`FrameInfo`)
The same data is available on the CPU as **one `Readonly<FrameInfo>` instance per view**, refilled each frame and borrowed for the call (MEM-3 to MEM-5; vector fields are `ReadonlyFloat32Array` views), and on the GPU as the `GlyphpadFrame` std140 uniform block. It is uploaded once per frame only while a plugin pass is active.

| Field | Meaning |
|---|---|
| `time`, `deltaTime`, `frameIndex` | Seconds since the view was created, seconds since the previous frame, frame counter |
| `viewport` (CSS px), `viewportDevice` (device px), `dpr` | Canvas size and device pixel ratio |
| `textRect` | The text area in device px (excludes gutter and chrome) |
| `scroll`, `scrollDelta` | Current scroll offset and change this frame (CSS px) |
| `scrollVelocity` | CSS px/s on x and y, smoothed with an exponential moving average and decaying to 0 after scrolling stops. *As built:* τ = 50 ms, reset after a 250 ms gap between frames, and 0 below 1 px/s, so a pass gated on it switches off. It comes from frame stage 0 (§3.1), so it accounts for wheel, scrollbar drag, autoscroll and programmatic smooth scroll alike |
| `cellSize`, `lineHeight` | Grid metrics in device px |
| `mainCursor` | Top-left of the main caret's cell in device px, y down from the canvas top |
| `surfaceOrigin` | Bottom-left of this Surface's region in the render target (§7.6.6) |
| `focused`, `reducedMotion`, `quality` | Focus state, the `prefers-reduced-motion` flag, and an adaptive quality hint from 0 to 1 (§7.5.6) |
| `themeBackground`, `themeForeground` | RGBA 0–1 (as built: sRGB values, not linearized) |

*As built:* `time` and `deltaTime` are seconds, with `deltaTime` capped at 0.1 s. The block is 36 floats (144 B) in std140 order: `vec4` fields first, then `vec2`, then scalars, so it packs with no padding.

#### 7.5.4 Continuous frames while animating
The frame loop runs only on demand (§3.1). To animate, a pass calls `const hold = view.holdFrames('motionBlur')`, which keeps requestAnimationFrame scheduling every frame until `hold.release()`. Holds are reference-counted per id.
- Dev builds warn when a hold has been active for more than 30 s with no visible change.
- `view.stats.activeHolds` lists the holders, so an editor that never goes idle is easy to diagnose.
- When a view is hidden (`document.visibilityState`) or scrolled off screen (IntersectionObserver), holds are suspended.
- *As built:* `hold.release()` is idempotent. The frame scheduler never runs frames for an invisible view, which is what suspends holds. The `activeHolds` counter is in the metrics export.

#### 7.5.5 Ordering, lifetime and context loss
- **Ordering**: the stage order is fixed (§7.5.1). Within a stage, passes run in ascending `order`, then by extension precedence, then by registration order. A post chain is linear: each pass's `input` is the previous pass's output, and `scene` is always the untouched scene texture.
- **Lifetime**: `setup` runs lazily the first time a pass is enabled, not when it is registered, so registering an unused effect costs nothing. When the pass leaves the configuration (compartment reconfigure or plugin destroy) or `view.destroy()` runs, every `ctx` resource is deleted and `dispose` is called. Per-pass GPU memory is reported in `view.stats.gpuMemory`.
- **Errors**: a shader compile or link error, or an exception in `setup` / `render`, disables that pass and reports it to the `exceptionSink` with GLSL line mapping in dev builds. *As built:* it fires the view's `passerror` event and records the message in `view.passErrors` (id → message), and a failed post pass passes its input through for the frame it failed in. *As built (M6a):* the message also goes to the `exceptionSink` facet when one is configured, and dev builds map GLSL compile errors to the shader's source lines (`mapShaderLog`). The frame graph is recompiled without it; if it was the last post pass, rendering returns to the direct-to-canvas path. The editor keeps drawing.
- **Device versus Surface scope**: pass resources are split into Device-scoped (`setupDevice`) and Surface-scoped (`setup`) ones. See §7.6.6 for shared-Device rules. *As built (M6a):* `setupDevice` / `disposeDevice` run once per Device per pass id, the resources are refcounted by the views using the pass, and they are invalidated on context loss and set up again with `restored = true`.
- **Context loss**: on `webglcontextlost`, all pass resources are marked invalid while the plugin's JS state is kept. On restore, core resources are rebuilt first (§7.4), then each enabled pass's `setup` runs again with `ctx.restored = true`. Persistent target contents are lost, and passes must tolerate starting from a cleared target. A pass whose shader hangs the GPU (a driver timeout) causes a context loss; if the same pass is active at three consecutive losses it is disabled.

#### 7.5.6 Canvas2D fallback and frame-budget accounting
- **Canvas2D fallback**: GPU passes are skipped. `view.capabilities.gpuPasses` is `false`, `renderpassunsupported` fires once per pass id, and the editor renders normally without the effect. A pass may provide an optional `fallback2d(ctx2d, frame)` hook for a cheap approximation (for example a tint overlay); otherwise it simply doesn't run.
- *As built (M6a):* the view config takes `gpuPasses: false` to turn passes off, and `fallback2d` draws on a 2D overlay canvas. Switching to it automatically when WebGL2 is unavailable comes with the Canvas2D renderer (M8).
- **CPU accounting**: each pass's `enabled`, `update` and `render` calls are timed into `view.stats` per pass id and counted toward frame stage 7 (§3.1). *As built:* `view.stats.passes` lists each pass's state, error, CPU ms and GPU bytes. The `passes` and `gpuPassUs` counters go into the metrics export, and `gpuPassUs` is -1 while unknown.
- **GPU accounting**: with `EXT_disjoint_timer_query_webgl2`, GPU time per pass is measured asynchronously, with results a few frames late. Without the extension, GPU time is reported as unknown, not as zero.
- **Budget**: plugin passes share a default allowance of **0.5 ms CPU and 2 ms GPU** per frame on top of the core budget (configurable). A pass over the allowance for 30 consecutive frames emits `budgetexceeded` with its id, and the `quality` hint in `FrameInfo` is lowered so well-behaved passes can reduce taps or resolution. With the opt-in `autoDisable`, a pass that stays over budget is turned off and a dev warning is logged. *As built (M6a):* all of it, with the allowance set through the `passBudget` facet from `glyphpad/gpu` (defaults 0.5 ms CPU, 2 ms GPU). Per-pass GPU timer queries feed the GPU check, and `autoDisable` can be set facet-wide or per pass.

#### 7.5.7 Worked example: motion blur while scrolling
A directional blur along the scroll velocity, applied to the text region only and active only while scrolling fast. It is allocation-free per frame, respects reduced motion, and holds frames so the blur fades out and the final frame is crisp.

*As built (`@glyphpad/motion-blur`, 0.9 KB min+brotli):* `motionBlur({ strength = 0.6, maxPx = 32 /* CSS px */, minVelocity = 400 })`. It differs from the sketch below in four ways. `enabled(frame, view)` takes the hold when velocity passes the threshold (`minVelocity × 0.25`) and releases it when velocity falls below it, because `update` doesn't run once the pass is off. The blur length is `velocity × deltaTime × dpr × strength`, clamped to `maxPx × dpr`. Taps scale with the length, from 2 to 33 and scaled by `quality`. The defaults were 0.5 and 16 px until a recorded 120 Hz trackpad flick moved 100–134 CSS px a frame: a half-length, 16 px blur left the text visibly stepping. Strength then went to 0.6, the demo setting preferred over 1 (at 1 and 64 px no line shape survives), and the limit to 32 px. Each tap samples at a half-texel offset, so one linear fetch averages two texels. The demo has a toggle and a strength slider, and `?blur` or `?blur=0.6` turns it on from the URL.

```ts
import { fullscreenPass } from 'glyphpad/gpu';

export function motionBlur({ strength = 0.5, maxPx = 24, minVelocity = 400 /* px/s */ } = {}) {
  let hold: FrameHold | null = null;
  return fullscreenPass({
    id: 'motionBlur',
    stage: 'post',
    region: 'text',
    uniforms: { uBlur: new Float32Array(2) },               // preallocated; mutated in update()
    enabled: (f) => !f.reducedMotion && Math.abs(f.scrollVelocity[1]) > minVelocity * 0.25,
    update(f, u, view) {
      const v = f.scrollVelocity[1];
      const px = Math.max(-maxPx, Math.min(maxPx, v * f.deltaTime * f.dpr * strength));
      u.uBlur[0] = 0; u.uBlur[1] = px * (0.5 + 0.5 * f.quality); // fewer effective px at low quality
      const moving = Math.abs(v) > minVelocity * 0.25;
      if (moving && !hold) hold = view.holdFrames('motionBlur');   // keep frames coming while velocity decays
      if (!moving && hold) { hold.release(); hold = null; }        // next frame: pass disabled, direct path, crisp
    },
    fragment: /* glsl */ `#version 300 es
      precision mediump float;
      #include <glyphpad/frame>
      uniform sampler2D uInput;
      uniform vec2 uBlur;            // blur extent in device px
      in vec2 vUV; out vec4 outColor;
      const int TAPS = 9;
      void main() {
        vec2 texel = 1.0 / vec2(textureSize(uInput, 0));
        vec4 acc = vec4(0.0);
        for (int i = 0; i < TAPS; i++) {
          float t = float(i) / float(TAPS - 1) - 0.5;   // symmetric taps along the scroll axis
          acc += texture(uInput, vUV + uBlur * texel * t);
        }
        outColor = acc / float(TAPS);
      }`,
  });
}

// Usage: a toggle in a Compartment, so it can be switched on and off at runtime
const fx = new Compartment();
extensions.push(fx.of([]));
view.dispatch({ effects: fx.reconfigure(motionBlur({ strength: 0.6 })) });
```
- **Cost while active**: the scene target plus 9 texture taps per text-area pixel, about 0.3–0.8 ms GPU at 1440p on integrated graphics. CPU cost is about 20 µs per frame. When idle, or with reduced motion on, the cost is zero and the editor draws straight to the canvas.
  - *Measured (Revision 10)* at DPR 2 on a 4000×2410 canvas, replaying Jake's recorded trackpad session through the demo's metrics export, in headless Chromium 159 with SwiftShader (a CPU rasterizer, not a GPU):
    - Editor CPU per frame stays far under the budget: p50 0.10 ms and p95 0.30 ms with the blur off, and p50 0.30 ms and p95 0.50 ms with it on.
    - The frames with the blur on cover about 2.5 times as many rows each, because SwiftShader runs fewer of them.
    - It holds 38.6 MB of target memory while on.
    - SwiftShader's timer queries put the pass at about 240 ms. That number says nothing about a real GPU, and neither does the 20 Hz the off run reaches.
  - Estimate for a real GPU: 9.6 M pixels × up to 17 bilinear fetches is about 160 M texel fetches. That is about 0.5–1 ms on an M2 Max, against the 8.3 ms frame at 120 Hz.
  - A recording from real hardware, with `?doc=lines&blur&record=20`, will report the real `gpuPassUs` wherever Chrome exposes `EXT_disjoint_timer_query_webgl2`. That recording is still owed.
- **Behavior**: a fling sets `scrollVelocity` high and the pass enables. The hold keeps the loop running as velocity decays, so the blur shrinks smoothly. Below the threshold the hold is released, the next frame disables the pass, and the frame graph returns to the direct path, so the final frame is pixel-identical to the editor without the plugin.
- **Testing**: inject a fixed `scrollVelocity` through the test clock and compare against a golden screenshot. Assert that no offscreen target exists once velocity reaches 0. *As built:* `bench.pinScrollVelocity(view, { x, y })` pins the velocity.
  - The golden tests run at DPR 1 and 2, plus a shared Device.
  - The GL-spy test asserts that a configured but disabled pass makes exactly the same GL calls as no pass.
  - The zero-allocation test runs with the blur on.
  - The fade-out test checks that the final frame is pixel-identical to the plain editor and that targets are freed after 2 s.

### 7.6 GPU Device and Surface (resolved: B8 / D25)
The benchmark plan's open question B8 asked whether pages with many editors hit the browser's WebGL context limit (typically about 16 live contexts; past the limit the oldest is lost). The answer is resolved as an architectural split that exists **from M2**, even though v1 pairs one Device with one Surface by default.

#### 7.6.1 Responsibilities
| `GpuDevice` (shared-capable) | `Surface` (one per `EditorView`) |
|---|---|
| WebGL2 context and its canvas, capabilities, extension queries | The editor's visible canvas element, CSS size, DPR, viewport |
| GL state cache, program cache (core programs, plus plugin programs keyed by source hash) | Scroll, row-slot table, dirty set, `FrameInfo`, frame holds |
| Glyph atlases and glyph table texture, shared by font configuration (§7.6.5) | Instance attribute streams (GPU buffers allocated *through* the Device, owned by the Surface) |
| Pools: ArrayBuffer size classes, render-target pool, slab allocators (§3.5) | Per-editor plugin pass chain instances, scene target and ping-pong targets |
| Context-loss detection and the restore sequence | Restoring its own buffers and re-uploading visible rows after a Device restore |
| GPU timer queries and device-level `stats` | Per-surface `stats` and budget accounting |

- Renderer code is written as `device.render(surface)` and never reads the default framebuffer size directly. A Surface is the only thing an `EditorView` holds; the Device is reached only through it.
- Both are subject to §3.5: Surfaces are generational handles inside the Device, and Device resources are pooled.

#### 7.6.2 Modes
```ts
new EditorView({ parent, state });                                // v1 default: private Device, one Surface
const gpu = GpuDevice.create({ shared: true });                   // opt-in shared mode, 'copy' presentation
// OverlayDevice.create() from glyphpad/overlay: 'overlay' presentation for fixed layouts (§7.6.3)
new EditorView({ parent, state, gpu });                           // many editors, one Device
gpu.stats; gpu.surfaces.count; gpu.destroy();                     // refcounted; destroyed after its last Surface
```
- **Private (default)**: the Device's canvas *is* the Surface's canvas. Rendering goes straight to it, with no copy and no behavior change from §7.1. The cost is one context per editor, which is fine up to a handful of editors per page. The docs recommend shared mode above about 8.
- **Shared (opt-in)**: one Device serves many Surfaces, driven by a **page-level `FrameScheduler`**. There is one per document, and private-mode editors register with it too, so a page always has a single requestAnimationFrame callback. Each frame the scheduler:
  1. picks the dirty Surfaces that are visible (IntersectionObserver) or holding frames;
  2. runs their CPU stages 0–6 (§3.1), focused editor first, then round-robin so none starve;
  3. renders each one on the Device and presents it.
  The §3.1 budget becomes a **device budget** (default 6 ms CPU per frame for all Surfaces). Work spills to the next frame per Surface, never inside a visible row.

#### 7.6.3 Presentation in shared mode: copy versus a single overlay canvas
| | **Copy (recommended default)** | **Single overlay canvas** |
|---|---|---|
| How | The Device renders into a hidden shared canvas, sized to the largest dirty Surface and grown in place. Immediately after each Surface renders, the result is copied to that editor's own canvas (a 2D context) with `drawImage(shared, sx, sy, w, h, 0, 0, w, h)`, in the same task, so `preserveDrawingBuffer` isn't needed. The `bitmaprenderer` + `transferToImageBitmap` path is used where it benchmarks faster | One `position: fixed`, full-viewport, `pointer-events: none` canvas over the page. It draws every visible editor at its bounding rectangle, clipped to its visible area |
| Per-frame cost | One GPU blit per **dirty** editor. Idle editors keep their last image for free | No copies |
| Memory | One extra backbuffer per editor (its 2D canvas) plus the shared canvas | One viewport-sized backbuffer |
| Page scroll, CSS layout and stacking | Correct automatically: each editor canvas is an ordinary element that the compositor scrolls, transforms, clips and stacks | Must track every editor's rectangle each frame. Page scroll runs on the compositor thread, so the overlay lags or tears during scroll. `overflow` clipping, transforms, modals and z-order above an editor all need manual handling, and some cases are impossible |
| Context loss | Editors keep showing their last frame (2D canvases survive WebGL loss) | Every editor goes blank until restore |
| Best for | General pages, documentation sites, notebooks, any scrolling layout | Fixed-layout app shells (IDE-like, no page scroll, no overlapping DOM over editors) |

**Decision**: shared mode defaults to **copy**. Overlay is an option, documented as suitable only for fixed layouts. The benchmark `life/many-editors` (B8 in the benchmark plan) measures both modes and the private default at 4, 16, 50 and 200 editors, recording frame time, GPU memory and context count.

#### 7.6.4 Isolation, context loss and iframes
- **GL state isolation between Surfaces**: at the start of each Surface's render, the Device re-applies the state the core relies on: framebuffer, viewport and scissor (offset to the Surface's region in shared mode), blend, program, VAO, texture units 0–N and UBO binding 0. Each Surface has its **own VAOs**, so attribute bindings never leak between editors. Nothing is assumed to carry over from the previous Surface.
- **Isolating plugin passes**: the existing contract still holds (a pass may change any state, and the cache is invalidated after it, §7.5.2), plus a full core state re-apply at every Surface boundary. Dev builds sample a set of `getParameter` checks after plugin passes and report leaked bindings, such as a bound framebuffer or an enabled vertex attribute array, with the pass id. Production skips the check (MEM-6).
- **Context loss affects every Surface on a Device at once**:
  - On loss, the model, input and IME keep working in every editor. Copy mode keeps showing last frames, while private and overlay modes go blank.
  - On restore, the Device rebuilds core programs, then atlases lazily as glyphs are requested, then pools. Surfaces restore in priority order (focused, then by visible area), each re-creating its buffers and re-uploading visible rows. The work is spread across frames under the device budget, so one long frame doesn't freeze the page.
  - Plugin passes re-run `setupDevice` once, then `setup` per Surface (§7.6.6).
  - Repeated losses (three within a minute) switch that Device's Surfaces to the Canvas2D renderer.
  - `maxSurfacesPerDevice` (default 64) and `GpuDevice.create({ group })` let large pages shard into several Devices, which limits the blast radius.
- **Iframes**: a Device belongs to **one document**. WebGL contexts and their resources can't be shared across documents, and cross-origin sharing is impossible. Each document gets its own page-level scheduler, and editors inside an iframe use their own Device (private or shared within that frame). Sharing a Device with a same-origin parent is deliberately unsupported in v1: requestAnimationFrame throttling and visibility differ per document, and the parent's lifetime would govern the child. The browser's context cap can be counted per renderer process, so same-site iframes may share it. The docs advise shared mode inside iframes that embed many editors.

#### 7.6.5 Sharing glyph atlases across editors
- The atlas key is `(font stack, size px, DPR, style set)`. Surfaces with the same key share atlas pages and the glyph table on the Device, refcounted by Surface; a different zoom level gets its own atlas. Glyph indices are therefore **Device-wide**, and instance streams are valid only on their own Device.
- Eviction is safe across Surfaces: each glyph has a `lastUsedFrame` (a `Uint32Array` on the Device frame counter). Only glyphs unused by every Surface for the eviction window can be evicted. The page cap is raised to 8 pages in shared mode.
- The stage-5 rasterization budget (§3.1) is per Device, with priority to the focused Surface, so a page of 50 editors opened at once warms up across a few frames instead of in one long frame.
- In shared mode with the Canvas2D fallback, the atlas is an `OffscreenCanvas` shared by every Surface's 2D renderer.

#### 7.6.6 How plugin render passes see a Device versus a Surface
- `PassContext` is split into two scopes:
  - `ctx.device` (`DeviceContext`): `program`, `buffer` and `texture` for **Device-scoped** resources such as a noise texture or color lookup table. These are created once per Device per pass id in an optional `setupDevice(dctx)` hook and refcounted by the number of Surfaces using the pass.
  - The **Surface-scoped** context: `ctx.target`, `ctx.persistentTarget` and per-Surface buffers, created in `setup(ctx)` and sized to that Surface.
- `render` receives that Surface's `FrameInfo` and `io`. In shared mode, the final `io.output` is the Surface's region of the shared canvas.
- New rules for passes:
  - Use `io.viewport`, not `gl.drawingBufferWidth`.
  - Subtract `FrameInfo.surfaceOrigin` when using `gl_FragCoord`. `fullscreenPass` handles both automatically.
  - Never cache GL bindings between calls.
- `holdFrames`, budget accounting and `budgetexceeded` are per Surface; `gpu.stats` also aggregates per Device. Two editors running the motion blur example share one compiled program and keep separate targets.
- *As built (M6a):* `setupDevice` and `ctx.device` are built (§7.5.5).

## 8. Extension (plugin) API

Built-in features such as line numbers, search, bracket matching, auto-close brackets and folding are written against this public API, which keeps it complete enough for third-party plugins.

### 8.1 Model
- An `Extension` is a value or a nested array of values. A configuration is flattened in order, with **precedence buckets** `Prec.highest | high | default | low | lowest`.
- **`Facet<Input, Output>`**: aggregates configuration from many extensions, for example `tabSize`, `readOnly`, `wordChars`, `inputIntents`, `decorations`, `gutters` and `renderPass`. A facet can derive its value from state.
- **`StateField<T>`**: persistent plugin state that is updated purely from transactions and can **provide** facet values (for example a field holding breakpoints that provides decorations and a gutter).
- **`StateEffect<T>`**: a typed message carried by a transaction (`addBreakpoint.of(line)`).
- **`Compartment`**: a slot that can be reconfigured at runtime, for example to switch language, theme, render passes or readOnly. `view.dispatch({ effects: langCompartment.reconfigure(python()) })`. `StateEffect.reconfigure` replaces the whole configuration, keeping compartment contents, and `StateEffect.appendConfig` adds to it.
- *Resolution (M1b):*
  - **Lookups:** facets and fields get global numeric ids, so `state.facet(f)` and `state.field(f)` index an `Int32Array` of slot addresses.
  - **Static values:** values that are all `of` are combined once per configuration.
  - **Computed values:** `compute(deps, fn)` / `computeN` / `from(field)` values declare their dependencies (`'doc'`, `'selection'`, fields, facets) and recompute only when one changes. They keep the old output when `compare` says it's equal.
  - **Evaluation:** slots resolve lazily with cycle detection, then all of them resolve eagerly. A state then drops its transaction, so it doesn't retain its predecessors.
  - **Sharing:** the configuration object is shared by every state until a reconfiguration.
  - **Built-in facets:** `EditorState.tabSize` (4), `indentUnit` (four spaces), `readOnly` and `wordChars`, plus the `commentTokens` facet for `toggleLineComment`.

### 8.2 View plugins and lifecycle
```ts
const plugin = ViewPlugin.define((view) => ({
  update(u: Readonly<ViewUpdate>) {},   // one reused instance per view (MEM-3); docChanged, selectionSet, viewportChanged, …
  destroy() {},               // remove listeners/DOM; also called on reconfigure removal
}), {
  decorations: (p) => p.decorations,   // optional: provide decorations from view-dependent state
  eventHandlers: { mousedown(e, view) { return false; } },
});
```
- **Lifecycle order**: `create` runs when the plugin enters the configuration (initial or via compartment). `update` runs **once per frame** in frame stage 2 (§3.1), receiving every transaction coalesced since the previous frame; a `dispatch` inside `update` is deferred to after the frame. Per-frame struct-of-arrays data (rows, selections) is borrowed for the duration of the call only (§3.3). `destroy` runs when the plugin leaves the configuration or `view.destroy()` is called. A `measure`/`write` scheduling helper (`view.requestMeasure`) batches DOM reads and writes to avoid layout thrashing.
- **Error isolation**: exceptions in plugins are caught, reported to an `exceptionSink` facet (which defaults to `console.error`), and the faulty plugin is disabled. The editor keeps running.
- **Teardown guarantee**: `view.destroy()` destroys plugins in reverse order, releases GPU resources, and removes every listener and DOM node the editor or its plugins registered through the API.

### 8.3 Commands, context keys and low-level input hooks (no keymaps in core)
**The core ships no key bindings and has no keymap concept.** No built-in extension binds a key, including `basicSetup` and the search panel. Instead, the core exposes everything a binding layer needs: a complete command API (§10), context keys for when-clauses, and raw input hooks. The standalone keybinding library (§11) is one such layer; a vim mode or a host app's own shortcut system are others.

**Commands**
- `type Command = (view: EditorView, args?: unknown) => boolean`. The return value says whether the command applied, so a binding layer can fall through to its next candidate on `false`. `StateCommand` works on `{state, dispatch}` for headless use and tests.
- **Registry**: `commands.of({ 'myPlugin.sortLines': { run, title, category, args?: ArgSchema, isEnabled?(view) } })` registers named commands. `view.exec(id, args)` runs one; `view.commands.list()` / `view.commands.get(id)` return metadata for palettes and binding UIs; `view.commands.onChange` fires when plugins add or remove commands.
- *Built in M1b at state level:*
  - **Registry facet:** the `commands` facet takes arrays of `{id, title, category, run, isEnabled?}`, and higher precedence wins per id.
  - **Lookup and run:** `getCommand`, `listCommands`, `isCommandEnabled` and `runCommand` fall back to the built-in catalog.
  - **Undo depth:** `undoDepth` / `redoDepth` are the inputs for `canUndo` / `canRedo`.
  - *Built in M3:* `view.exec(id | handle, args)` and `view.commands` (`get`, `list`, `resolve` to a stable handle, `isEnabled`, `onChange`) look up the facet first, then the view commands, then the built-in catalog. `view.context` holds the core keys in struct-of-arrays slots, refreshed after each update only when someone has read or subscribed to them. The core keys `languageId`, `overwriteMode` and `wordWrap` are declared with fixed values until the features behind them exist.

**Context keys** (the input to when-clauses)
- `view.context` is a small typed store of named values, kept in struct-of-arrays slots so reads are cheap: `get(name)`, `subscribe(name | '*', fn)`, `declare(name, type, description)`.
- Core keys: `editorFocus`, `editorTextFocus`, `readOnly`, `composing`, `hasSelection`, `hasMultipleSelections`, `cursorCount`, `languageId`, `canUndo`, `canRedo`, `overwriteMode`, `wordWrap`, `isMac` / `isWindows` / `isLinux`.
- Built-in extensions add their own, for example `searchPanelOpen`, `searchInputFocus`, `tooltipVisible`, `foldable`. Plugins add keys with `contextKey.of({ name, type, compute: (state | view) => value })`; values are recomputed lazily when the inputs they depend on change.

**Low-level input hooks** (priority-ordered; returning `true` means handled, which calls `preventDefault` and stops core handling)
- `inputHooks.keydown(event: KeyboardEvent, view, info: Readonly<KeyInfo>)` / `inputHooks.keyup(...)`: the raw event, delivered **before** the core's own handling. `info` is a borrowed, reused struct (MEM-3) holding the precomputed keystroke integer, `code`/`key` ids, modifier bits, `repeat` and `composing`, so hooks don't re-derive them. The core never consumes a key on its own, apart from what native textarea editing does (below). The event comes with `view.isComposing`, and hooks are skipped automatically for `isComposing` or keyCode 229 events unless a hook opts in with `{ duringComposition: true }`, which protects IME.
- `inputHooks.beforeinput(event, intent, view)`: intercepts a native editing intent (`insertText`, `insertLineBreak`, `deleteContentBackward`, `historyUndo`, …) before the core maps it to a command.
- `inputHooks.composition(info: Readonly<CompositionInfo>, view)`: observes IME composition. `info` is reused, with `phase` as an enum int and `data` taken from the browser event. It cannot cancel it, because composition is owned by the OS.
- `inputHooks.focus` / `blur` with `relatedTarget`; `view.hasFocus`.
- `view.inputTarget`: the hidden textarea element, for libraries that attach their own listeners. `view.dom` is the root element, for scoped shortcuts.

**What the core still does without any binding layer** (the native-intent baseline, §13.3)
- Text insertion, IME, paste and drop arrive as `beforeinput` intents and always work.
- The platform's own editing intents map to core commands through a configurable `inputIntents` facet:
  - `insertLineBreak` / `insertParagraph` → `insertNewline`
  - `deleteContentBackward` / `deleteContentForward` → `deleteCharBackward` / `deleteCharForward`
  - `deleteWordBackward` / `deleteWordForward` → `deleteWordBackward` / `deleteWordForward`
  - `deleteSoftLineBackward` → `deleteToLineStart`
  - `historyUndo` / `historyRedo` → `undo` / `redo`
  - `insertReplacementText` → autocorrect replacement. *As built (M3):* it stays native and the textarea diff is reconciled into one `input.type` transaction, so spellcheck and autocorrect need no command.
  Each mapping can be overridden or disabled. *As built (M3):* `inputIntents.of({ intent: commandId | null })`, where higher precedence wins per intent and `null` disables one; `inputIntents.of(null)` clears them all. Formatting intents and an unmapped intent from a known set are prevented, so the textarea never diverges silently.
- Native caret movement inside the textarea's context window (unbound arrow keys, screen-reader cursor movement, mobile caret handles) is reconciled into the editor selection. A bare editor is therefore usable and accessible: typing, Enter, Backspace, arrows and undo work, and Tab moves focus (no trap). Everything else needs a binding layer.

### 8.4 Decorations
Decoration sets are `RangeSet`s mapped through changes and provided via the `decorations` facet from a StateField (document-tied) or a ViewPlugin (viewport-tied, computed only for visible ranges). Internally they are chunked struct-of-arrays with interned `styleId`s (§3.2). The fast way to build one is `RangeSetBuilder.add(from, to, styleId)`; the object forms below are converted when the set is built (§3.3).

| Kind | Purpose | Rendering |
|---|---|---|
| `Decoration.mark({ style })` | Color, background, bold/italic, underline/squiggle/strike, opacity | Resolved into per-cell attributes in the GL passes |
| `Decoration.line({ style })` | Whole-line background or gutter class (diff added/removed, error line) | Background rectangle pass |
| `Decoration.widget({ widget, side })` | Inline content: inlay hints, color swatches, code lens | Takes N cells in the visual row. `WidgetType.toCells()` renders it in GL from text or an icon atlas; `toDOM()` places a DOM element over the cells |
| `Decoration.replace({ widget? })` | Hide a range, for example a fold placeholder `…` | Cells removed from layout and mapped by the fold map |
| `Decoration.block({ widget, height })` | Full-width rows between lines, for example inline diff views or error peek | Inserts virtual rows of whole line heights so the grid stays aligned |

Style resolution order: theme base → highlighter tokens → mark decorations by precedence → selection and cursor.

*As built (M6a):* `Decoration.mark` (foreground color, background, underline, squiggle), `Decoration.line`, `Decoration.set` and `Decoration.none`, provided through the `decorations` facet. Widget, replace and block decorations move to M8, with folding and block widgets.

### 8.5 Gutters
```ts
gutter({
  id: 'breakpoints', side: 'left', width: 2 /* cells */ | 'auto',
  markers: (view) => breakpointSet,                    // RangeSet<GutterMarker>
  lineMarker: (view, lineNumber, lineFrom) => NO_MARKER, // primitives in, marker id out (MEM-1)
  domEventHandlers: { mousedown(view, line, e) { toggleBreakpoint(view, line); return true; } },
})
```
- `GutterMarker` renders as GL text or icon cells (`toCells`), or as DOM (`toDOM`) for rich markers.
- Built-in gutters: line numbers (absolute or relative), fold markers, and diff/change bars. Gutters stack in precedence order, and an `'auto'` width grows with content, such as the digit count of the last line number.
- *As built (M6a):* the `gutters` facet and `gutter()` helper, drawn as a second scissored text draw with no horizontal scroll. Gutter clicks go to the gutter's `domEvent` before the mouse gestures. `lineNumbers()` is in the `glyphpad/gutter` subpath; fold and diff gutters come with the M6b built-ins.

### 8.6 Overlays and panels
- **Overlays** (tooltips, autocomplete, hover cards, lightbulbs): `showTooltip.of({ pos, above?, create: (view) => ({ dom, mount?, update?, destroy? }) })`. The view positions DOM elements with `coordsAtPos`, keeps them in sync with scrolling, clamps them to the editor or window, and hides them when their anchor scrolls out of view. Hover tooltips get a `hoverTooltip(source, { delay })` helper.
- **Panels**: `showPanel.of((view) => ({ dom, top: true }))` docks DOM at the top or bottom (search bar, status line). Panels take space from the canvas viewport. They bind no keys; a focused panel publishes context keys (`searchInputFocus`) so a binding layer can scope bindings to it.
- Overlay DOM lives in an editor-owned layer that inherits theme CSS variables, so plugins style it with ordinary CSS.
- *As built (M6b):* `glyphpad/tooltip` has `showTooltip`, `hoverTooltip(source, { delay })`, `tooltipBox` and the `tooltips` host; `glyphpad/panel` has `showPanel` and the `panels` host, which wraps `view.dom` in a flex column so panels take height from the canvas. Both set `--gp-background`, `--gp-foreground`, `--gp-selection` and `--gp-gutter` from `view.theme`, and follow the new `theme` view event. Tooltips are placed with `coordsAtPos` and reposition on `scroll`; that path allocates (DOM style strings), which is why it sits outside the zero-allocation suites.

### 8.7 Events and hooks
- `EditorView.updateListener.of((u) => …)`: runs after each transaction on the event clock, without layout (commit, save, telemetry). View plugins get the coalesced per-frame update instead.
- `EditorView.domEventHandlers({ mousedown, contextmenu, paste, drop, … })`: priority-ordered; returning `true` stops default handling. Keyboard, `beforeinput`, composition and focus go through `inputHooks` (§8.3).
- `EditorView.inputHandler.of((view, from, to, text) => boolean)`: intercepts typed text, for auto-close brackets and auto-indent triggers.
- `EditorState.transactionFilter` / `transactionExtender`: veto or rewrite transactions, for example read-only regions or forcing selection into a range.
- `EditorView.mouseSelectionStyle.of(...)`: replaces or augments the drag-selection gesture (§9).
- `view.on('focus' | 'blur' | 'contextlost' | 'contextrestored' | 'fontsready' | 'budgetexceeded' | 'renderpassunsupported', handler)`: returns an unsubscribe function.
- `view.lineData.defineColumn(name, TypedArrayCtor)`: plugin-owned per-line columns kept aligned through edits (§3.3).
- Typed `StateEffect`s act as the plugin-to-plugin messaging bus.

### 8.8 Examples (written out in full in the docs site)
```ts
// 1) Highlight trailing whitespace (viewport-tied decoration)
const trailingWs = ViewPlugin.define((view) => {
  const ws = view.styles.intern({ background: '#f004' });            // numeric styleId, interned once
  const build = (v: EditorView) => matchDecorator(/[ \t]+$/gm, ws, v); // writes via RangeSetBuilder, no per-range objects
  let decorations = build(view);
  return { get decorations() { return decorations; },
           update(u) { if (u.docChanged || u.viewportChanged) decorations = build(u.view); } };
}, { decorations: (p) => p.decorations });

// 2) Breakpoint gutter backed by a StateField
const toggleBp = StateEffect.define<number>();
const bpField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update: (set, tr) => applyToggles(set.map(tr.changes), tr.effects, toggleBp),
});
const breakpoints = [bpField, gutter({ id: 'bp', markers: (v) => v.state.field(bpField),
  domEventHandlers: { mousedown: (v, line) => (v.dispatch({ effects: toggleBp.of(line.from) }), true) } })];

// 3) Custom command + palette entry; binding it is the binding layer's job (here @glyphpad/keys, §11)
const sortLines: Command = (view) => { /* build one ChangeSet over selected lines */ return true; };
const sortExt = commands.of({ 'lines.sort': { run: sortLines, title: 'Sort Lines', category: 'Lines' } });
keymap.add([{ key: 'f9', command: 'lines.sort', when: 'editorTextFocus && !readOnly' }]);

// 4) Raw key hook: a minimal "hold Space to pan" mode without any keymap concept
const spacePan = inputHooks.of({
  keydown: (e, view) => (e.code === 'Space' && !e.repeat && view.context.get('readOnly') ? (startPan(view), true) : false),
  keyup:   (e, view) => (e.code === 'Space' ? (stopPan(view), false) : false),
});

// 5) Auto-close brackets via inputHandler (built-in, shown as a reference)
// 6) Hover tooltip showing a token's type from a language server bridge
// 7) Motion blur while scrolling: a post-processing render pass (§7.5.7)
```

### 8.9 Built-in extensions (out of the box)
Shipped as subpath exports and combined in `basicSetup`: line numbers, active line highlight, bracket matching, auto-close brackets, auto-indent, comment toggle, search and replace panel (regex, case, whole word, in selection), occurrence highlighting, folding (indentation-based plus syntax-based), indent guides, whitespace rendering, history, and a read-only toggle. **None of them bind keys.** Each exposes commands and context keys, and the demo app's VS Code keymap (§12) shows how to bind them.

*As built (M6b):* each is its own subpath on the public API only, and the ones that draw use render layers, so cursor moves and scrolling relayout no rows.
- `glyphpad/active-line` (`highlightActiveLine`), `glyphpad/occurrences` (`highlightOccurrences`: the selection, or the word at the cursor), `glyphpad/indent-guides` (`indentGuides`) and `glyphpad/whitespace` (`highlightWhitespace`, modes `all`, `trailing`, `selection`). The core's `LayerSink` gains `box(line, col, x, y, w, h, color)` for marks inside a cell.
- `glyphpad/brackets`: `bracketMatching` (textual, so brackets in strings and comments count until M7's trees) and `closeBrackets` (auto-close, type-over, wrapping selections, at every cursor; Backspace in an empty pair deletes both through an `inputHooks.beforeinput` hook, and `brackets.deleteBracketPair` is registered).
- `glyphpad/search`: `search()` with the panel, match highlighting, `search.*` commands and the `searchPanelOpen` / `searchInputFocus` keys. Matches don't span lines. Regex replacements expand `$1`. The panel binds no keys; the demo binds Enter, Shift+Enter, Escape, F3 and the option toggles to the context keys.
- `glyphpad/basic-setup`: `basicSetup` (line numbers, history, all of the above, whitespace in selections) and `minimalSetup`. Comment toggle and auto-indent are core commands already; folding and the read-only toggle are not built.

### 8.10 GPU render passes
Plugins can add custom-shader render passes and post-processing. This is specified in §7.5, because it is part of the renderer's frame graph. Built in Revision 10, ahead of M6.

## 9. Mouse interaction

### 9.1 Hit testing
`(x, y)` maps to a visual row through the row-offset math, then to a column as `round((x − gutterWidth + scrollLeft) / cellWidth)`, which snaps to the nearest grapheme boundary (a wide character snaps to its start or end), and finally to a document offset through the line's column map. This is O(1) for fast-path lines and O(log n) otherwise. Positions past the end of a line clamp to the line end, except during box selection (§9.4).

### 9.2 Gesture matrix (defaults; all configurable)
| Gesture | Result |
|---|---|
| Click | Collapse to a single cursor at the point |
| Shift-click | Extend the main selection to the point |
| Drag | Select a character range, with autoscroll when the pointer leaves the viewport (speed proportional to distance) |
| Double-click / double-click-drag | Select a word, then extend by whole words. Word characters come from the `wordChars` facet, per language |
| Triple-click / triple-click-drag | Select a line including its newline, then extend by whole lines |
| Alt-click (Option on macOS) | Add a cursor; Alt-clicking an existing cursor removes it. `multiCursorModifier: 'alt' | 'mod'` matches VS Code's setting |
| Alt-drag | Add a new selection range while keeping the existing ones |
| Shift-Alt-drag or middle-button drag | **Box selection** (§9.4) |
| Drag a selection | Move the text; with Alt (or Ctrl on Windows), copy it. Multi-range drags move all ranges. Can be disabled |
| Gutter click / drag | Select whole lines; line-number drag extends by lines |
| Right-click | `contextmenu` event with position and selection exposed to plugins. The selection is not moved if the click lands inside it |
| Middle-click (Linux) | Optional primary-selection paste |

- Click counts come from the browser's `event.detail`, with a fallback timer and a distance threshold. Drags use pointer capture so a drag stays tracked outside the canvas.
- Presses, clicks and modifier changes dispatch immediately. Pointer movement during a drag is only recorded, then sampled once per frame into at most one selection transaction (§3.1). Autoscroll steps in the frame loop, scaled by frame delta time.
- All gestures go through `mouseSelectionStyle`, so plugins can override them, for example for vim-mode visual selection.
- *As built (M5):*
  - `view/mouse.ts` implements the whole table except middle-click primary paste, which stays native: a plain middle-click pastes where the browser puts it, and a middle-button drag is a box selection that swallows the paste Linux Chrome sends after it. The view takes `mouse: { multiCursorModifier, dragAndDrop }`.
  - Click counts use the event's `detail` when the browser sets one, and otherwise a 500 ms, 4 px fallback counter. A fourth click acts as a third.
  - Drag and drop works inside the editor only: a drop caret follows the pointer, and the drop is one transaction (`move.drop`, or `input.drop` for a copy). A drop inside or at the edge of the selection does nothing, and a click inside the selection without dragging places the cursor. Dragging text in from or out to other applications is deferred.
  - Right-click moves the cursor unless it lands in the selection. `view.on('contextmenu', (view, info) => …)` gets the position, `inSelection` and the native event.
  - *M6a:* the gutter gestures act on the real gutters, and `mouseSelectionStyle` can replace the gestures (a `CUSTOM` mouse mode hands the drag to the plugin).
### 9.3 Touch and pen
Pointer events: tap places the cursor, long-press selects a word and shows selection handles (drawn in GL and hit-testable), and handle drags adjust the selection. Panning has inertia (§9.6). Pen behaves like a mouse.
- *As built (M5):* a long press is 500 ms within 8 px. The handles are square knobs under each end of the main range, drawn in the caret color, and they hide on any other selection change. Pan velocity is smoothed per move and decays with a 325 ms time constant, and a finger that rests 100 ms before lifting leaves no momentum. Deferred: the magnifier, native-looking teardrop handles, and the soft-keyboard behavior of iOS and Android (with the cross-browser matrix).

### 9.4 Box (column) selection
- Defined by an anchor and head in **visual (row, column)** space. Each row in the box produces one `SelectionRange` covering `[startCol, endCol)`, converted through that row's column map so tabs and wide characters are handled; a wide character that straddles the box edge is included whole.
- Rows shorter than the box start column get an empty cursor at the line end (VS Code behavior, no virtual space; see D11).
- Keyboard equivalent: the commands `boxSelectUp/Down/Left/Right` (plus page variants) extend the box. The core binds none of them; the demo keymap uses `Shift-Alt-Arrow` / `Ctrl-Shift-Alt-Arrow`.
- *As built (M5):* `boxSelection(state, aLine, aCol, hLine, hCol)` and `boxSelect*` in `commands/box.ts` (the page variants are view commands). The geometry is remembered per `SelectionSet`, so the keyboard grows a box the mouse started; any other selection change starts a new box from the main range. The head column counts on past line ends, so a box keeps its shape over short lines. The demo binds Shift+Alt+Cmd+arrows on macOS and Ctrl+Shift+Alt+arrows elsewhere. On Linux, Ctrl+Shift+Alt+Up/Down is Copy Line, so only the mouse and the horizontal and page keys reach box selection there.

### 9.5 Wheel and trackpad
- `wheel` listener (non-passive only on the canvas) with deltas normalized across `deltaMode`. Deltas are summed in the handler and applied once in frame stage 0 (§3.1), so a burst of events costs one layout. Precise trackpads scroll pixel-exactly; notched wheels scroll by `wheelLines` × lineHeight. Shift-wheel scrolls horizontally.
- Lock to the dominant axis per gesture, smooth scrolling for notched wheels (can be disabled; respects reduced motion), and `overscroll-behavior: contain` to avoid scroll chaining. At a document edge, events pass to the page.
- Ctrl/Cmd-wheel zoom (opt-in) changes font size, re-measures metrics and rebuilds the atlas lazily. Trackpad pinch arrives as Ctrl-wheel.

### 9.6 Scrollbars and overview ruler
- **Custom scrollbars** (decision D10, resolved). Native scroll containers hit browser element-height limits: about 17.9M px in Firefox (roughly 0.9M lines at 20 px) and 33,554,428 px in Chrome (measured: 1,677,721 lines at 20 px; a 10M-line document is silently truncated). Scroll position is a float64 in document px; GPU-side positions stay viewport-relative through the row-offset table, because a float32 absolute y has a 16 px ulp at 10M lines. Custom scrollbars also allow an overview ruler.
  - Vertical and horizontal bars with drag thumb, click-to-page, auto-hide or always-visible modes, and a minimum thumb size. They are rendered in GL with a DOM hit layer that has `aria-hidden`; keyboard and screen readers navigate through the textarea, not the bars.
  - **Overview ruler** on the vertical track shows markers for selections, search hits, diagnostics and diff hunks, provided by a facet that any plugin can contribute to.
  - Momentum for touch panning comes from a velocity-tracking inertia model.
- Scroll API: `view.scrollTo({ top, left })`, `view.scrollIntoView(pos, { y: 'center' | 'nearest', margin })`, plus a `scroll` event. Scroll position is part of view state that can be serialized.

## 10. Command API

```ts
import { commands as cmd } from 'glyphpad';
cmd.selectAll(view);                          // direct call, returns boolean
view.exec('editor.selectAll');                // by id (binding layers, palettes, host apps)
view.exec('editor.cursorMove', { to: 'wordEnd', count: 3, select: true }); // generic, parameterized motion
view.exec('editor.scrollToLine', { line: 120, align: 'center' });
view.setSelections([{ anchor: 0, head: 5 }, { anchor: 20 }]);  // programmatic selection (warm path)
view.setSelectionsFrom(anchors, heads, n);    // hot path: typed arrays, no objects
const sel = view.selection;                   // borrowed accessor: sel.count, sel.anchor(i), sel.head(i), sel.anchors()
view.getSelections(out);                      // fills caller storage; view.selectionToJSON() allocates (cold)
const h = view.commands.resolve('editor.cursorMove');  // numeric handle, resolved once
view.exec(h, MOVE_3_WORDS);                   // args precompiled and frozen once (MEM-6)
```

Each built-in command has a stable id (`editor.*` for core, `search.*` / `fold.*` etc. for built-in extensions), a typed function export, metadata (title, category, argument schema), an `isEnabled(view)` check and, where it makes sense, a `StateCommand` form for headless use. **No command has a default key binding.**

| Group | Commands (ids omit the `editor.` prefix) |
|---|---|
| Selection | `selectAll`, `selectLine`, `selectWord`, `expandSelection` / `shrinkSelection` (syntax-aware when a tree exists), `selectNextOccurrence`, `selectAllOccurrences`, `skipOccurrence`, `addCursorAbove` / `addCursorBelow`, `addCursorsToLineEnds`, `splitSelectionIntoLines`, `selectMatchingBracket`, `selectToBracket`, `collapseSelection`, `clearSecondaryCursors`, `undoSelection` / `redoSelection`, `boxSelectUp/Down/Left/Right/PageUp/PageDown`, `setSelections(ranges)` |
| Cursor motion (each has a `select*` variant) | `cursorCharLeft/Right`, `cursorWordLeft/Right`, `cursorWordEndLeft/Right`, `cursorSubwordLeft/Right`, `cursorLineUp/Down`, `cursorPageUp/Down`, `cursorLineStart` (smart Home: toggles first non-space / column 0), `cursorLineStartHard`, `cursorLineEnd`, `cursorDocStart/End`, `cursorMatchingBracket`, `cursorMove({ to, by?, count?, select? })` (generic and parameterized, for vim-style counts and motions), `cursorTop/Middle/BottomOfViewport` |
| Editing | `type(text)` (goes through `inputHandler`, so auto-close applies), `insertText(text)` (raw), `insertNewline`, `insertNewlineAndIndent`, `insertLineAfter` / `insertLineBefore`, `insertTab`, `indentOrInsertTab`, `deleteCharBackward/Forward`, `deleteWordBackward/Forward`, `deleteSubwordBackward/Forward`, `deleteToLineStart/End`, `deleteLine`, `duplicateLine` (up/down), `moveLineUp/Down`, `copyLineUp/Down`, `indentMore` / `indentLess`, `toggleLineComment` / `toggleBlockComment`, `transposeChars`, `joinLines`, `sortLines`, `upperCase` / `lowerCase`, `trimTrailingWhitespace`, `toggleOverwriteMode` |
| History | `undo`, `redo` |
| Clipboard | `copy`, `cut`, `paste`, `copyLine` / `cutLine` (async; use the Clipboard API where permitted) |
| Search (`search.*`) | `open`, `close`, `findNext` / `findPrevious`, `replaceNext`, `replaceAll`, `selectAllMatches`, `toggleCaseSensitive`, `toggleRegex`, `toggleWholeWord`, `toggleInSelection`, `focusInput` / `focusReplace` |
| View | `scrollLineUp/Down`, `scrollPageUp/Down`, `scrollToLine`, `revealCursor`, `zoomIn` / `zoomOut` / `zoomReset`, `fold` / `unfold` / `foldAll` / `unfoldAll` / `foldLevel(n)` / `toggleFold`, `toggleWordWrap`, `toggleTabFocusMode`, `setCursorStyle('line' \| 'block' \| 'underline')`, `focus` / `blur` |
| Meta | `cancel`: runs the `cancelHandlers` facet in priority order (close tooltip, then panel, then clear secondary cursors, then collapse selection) and stops at the first that applies. This gives Escape one bindable meaning |

Commands act on every selection range and produce one transaction, so one undo step, tagged `userEvent: 'command.<id>'` (for example `'command.editor.moveLineUp'`). The exceptions are typing and deletion commands. They are tagged `input.type` / `input.newline` / `delete.backward` / `delete.word.forward` and so on, so history groups them (§4.4). Motion and selection commands that wouldn't move anything also return `false`. Commands that don't apply (for example `undo` with empty history, or `search.findNext` with the panel closed) return `false`, so a binding layer can fall through. Commands receive `args` as `Readonly` and must not retain or mutate them (MEM-4, MEM-5).

### 10.1 Action audit: everything a keymap needs is public
A complete binding layer needs five things, all of them public API:
1. **Commands** for every editing, motion, selection, scroll, search, fold, view and focus action. The VS Code keymap in the demo (§12) was drafted against the catalog above, and every binding resolves to a public command id.
2. **Arguments** for parameterized actions: `cursorMove`, `foldLevel`, `scrollToLine`, `setCursorStyle`, `type`. These cover vim/emacs-style counts and motions without private hooks.
3. **Applicability**: the boolean return value and `isEnabled(view)` for fall-through and greyed-out menu items.
4. **Context**: `view.context` keys for when-clauses, including the ones built-in extensions publish.
5. **Raw input**: `inputHooks` for keys, `beforeinput`, composition and focus; `view.inputTarget` and `view.dom` for attaching listeners; `inputIntents` to override native editing intents.

The audit is enforced in CI:
- a test fails if any binding in the demo keymap targets a non-public id;
- a coverage report lists every public command with no binding, each of which must be either bound or allow-listed with a reason (for example `sortLines` is palette-only);
- api-extractor guards the surface.

## 11. Keybinding library (`@glyphpad/keys`, standalone)

A separate package with **zero dependencies, and no dependency on the editor**. It works with any DOM target: the editor, a canvas game, a web app shell. Bundle target ≤ 6 KB min+gz.

### 11.1 Declarative API
```ts
import { createKeymap, attach } from '@glyphpad/keys';

const keymap = createKeymap({
  layers: ['default', 'extension', 'user'],             // later layers win
  bindings: [
    { key: 'mod+d',             command: 'editor.selectNextOccurrence', when: 'editorTextFocus' },
    { key: 'mod+k mod+c',       command: 'editor.toggleLineComment',    when: 'editorTextFocus && !readOnly' },
    { key: 'escape',            command: 'search.close',                when: 'searchPanelOpen', priority: 10 },
    { key: 'shift+alt+down',    command: 'editor.copyLineDown' },
    { key: { mac: 'cmd+backspace', default: 'ctrl+shift+backspace' }, command: 'editor.deleteToLineStart' },
    { key: 'g g',               command: 'vim.goToTop', when: 'vimNormal' },          // modifier-free sequence
    { key: '[Slash] mod',       command: 'editor.toggleLineComment' },                // physical key (layout-independent)
    { key: 'mod+d', command: '-editor.selectNextOccurrence', layer: 'user' },         // unbind (VS Code "-command" style)
  ],
});

const detach = attach(keymap, target /* Element | Window | adapter */, {
  context,                                   // when-clause source: { get(name) } or an editor adapter
  run: (command, args, event, match) => view.exec(command, args),  // return false to fall through
  // command: interned id string; args: precompiled, frozen Readonly; match: borrowed Readonly<MatchInfo> (§3.5)
});
```
- **Format**: bindings are plain data, so they load from a JSON file compatible with VS Code `keybindings.json` (`key`, `command`, `when`, `args`, `-command`), validated against a JSON schema the package ships.
- **Runtime changes**: `keymap.add(bindings, layer)` / `keymap.remove(handle)` / `keymap.setLayer(name, bindings)`. Recompilation is incremental per layer.
- **Utilities**: `keymap.lookup(command, context?)` (reverse index for menus and palettes; returns a memoized `ReadonlyArray`), `formatKey(binding, platform)` (`⌘D` versus `Ctrl+D`), `keymap.record(target)` (capture a keystroke for "press a shortcut" UIs), `keymap.conflicts()`, and `keymap.explain(event)` (dev trace of which bindings were considered and why each did or didn't match).

### 11.2 Keys, platforms and layouts
- **Syntax**: `ctrl`, `shift`, `alt` / `option`, `meta` / `cmd` / `win` / `super`, and **`mod`** (Cmd on macOS, Ctrl elsewhere). Keys are case-insensitive `+`-joined chords; sequences are space-separated.
- **Per-platform bindings**: `{ mac, win, linux, default }`. The platform is detected from `navigator.userAgentData.platform`, falling back to `navigator.platform`, and can be overridden for tests.
- **Layout independence**: by default a binding names a *logical* key (`mod+/`). Matching works like this:
  1. **Named keys** (Enter, arrows, F1–F24, Escape, Tab, Backspace) match on `event.key`.
  2. **Characters** match on `event.key` when the active layout produces a Latin character for that key. When it doesn't (Cyrillic, Greek, Hebrew, a dead key, or macOS Option producing `ç`), matching falls back to the US-layout character for `event.code`. So `mod+c` works on a Russian layout and `alt+c` works on a Mac.
  3. **`[Code]` syntax** (`[KeyZ]`, `[Slash]`) always matches the physical key, for games and position-based shortcuts.
  4. **Global `dispatch: 'code'` mode**, like VS Code's `keyboard.dispatch`, makes every character binding physical (D18). Where Chromium's `navigator.keyboard.getLayoutMap()` is available, it is used to *display* bindings in the user's layout.
- **AltGr**: on Windows, AltGr arrives as Ctrl+Alt. Events with `getModifierState('AltGraph')` are treated as text input and never match `ctrl+alt` bindings, unless a binding names `altgr` explicitly. This keeps `@` and `{` typable on European layouts.

### 11.3 Chords, sequences and timeouts
- Bindings compile into a **trie-shaped state machine**. A key that only advances a prefix enters a *pending* state, emits `onPending(prefix: Readonly<PendingChord>)` for a status-bar hint and swallows the event. `PendingChord` is reused; its `format()` builds a display string only when called.
- **Chords** (`mod+k mod+c`) wait indefinitely by default, as in VS Code (`chordTimeout` is configurable). An unmatched second key cancels the chord; it is swallowed by default (`onUnmatched: 'swallow' | 'replay'`). Escape or a blur also cancels it.
- **Ambiguous prefixes** in modifier-free sequences (both `g` and `g g` bound) resolve after `ambiguityTimeout` (default 1000 ms, like vim's `timeoutlen`), or immediately when the next key disambiguates.
- **Modifier taps** such as `shift shift` (double-tap) are detected on keyup with a tap window.
- **Key repeat**: `repeat: false` on a binding ignores auto-repeat.

### 11.4 Scopes, when-clauses, precedence and conflicts
- **Scopes**: each `attach` creates a scope at a DOM target. A keydown is resolved from the **innermost focused scope outward** along the focus path (panel → editor → app → window). The first scope with a matching binding whose command applies wins.
- **When-clauses** use VS Code-compatible syntax: `&&`, `||`, `!`, `==`, `!=`, `<`, `<=`, `>`, `>=`, `=~ /regex/`, `in`, `not in`, and parentheses. They are parsed once at bind time into a **bytecode program** evaluated by a tiny stack VM over context *slots*, with no `eval`, so the library is CSP-safe. Context names are interned into slot indices; undeclared names evaluate as false and trigger a dev warning that suggests the closest declared name.
- **Precedence** among candidates for the same keystroke in a scope: (1) higher `priority`, (2) later layer (`user` > `extension` > `default`), (3) later registration. The library tries candidates in that order, and the first whose when-clause passes **and** whose `run` doesn't return `false` wins. This is how `escape` can close the search panel, then fall back to `editor.cancel`.
- **Conflict detection**: `keymap.conflicts()` statically reports bindings with the same sequence and overlapping when-clauses (identical, both empty, or one implying the other via a conservative check), and prefix shadowing (a single-key binding that hides a chord). The demo's keybinding editor shows these.

### 11.5 Fast matching with no allocation per keystroke
- **Keystroke encoding**: one 32-bit integer = keyId (u16, from an interned table of named keys, US characters and codes) | modifier bits (ctrl, shift, alt, meta, altgr) << 16. It is computed from `event.key` / `event.code` through precomputed lookup tables, never by string concatenation.
- **Transitions**: an open-addressed hash table in an `Int32Array` keyed by `(state, keystroke)` maps to the next state and the start of a candidate list. Candidate lists are precomputed in `Int32Array`s sorted by precedence.
- **When-clauses**: bytecode in an `Int32Array`; context values sit in a `Float64Array` of slots plus an interned-string table, so equality is integer comparison.
- *As built (M4):* `pnpm keys:alloc` (CI) sends 10,000 synthetic keydowns and keyups through the built bundle with the demo keymap plus a failing conditional sequence, a `[Code]` binding and a modifier tap, under V8's sampling heap profiler at a 32 B interval; it samples 0 B in the bundle and fails on any sample. A matched or unmatched keydown plus keyup costs about 50 ns in Node 22. The profiler has to keep samples of objects collected by minor and major GC, and samples of keys functions inlined into the driver are attributed to the driver's frame, so the check counts both.
- **Per keystroke**: one encode, one hash probe, a short loop over candidates and their bytecode. No objects, arrays, closures or strings are created on either the matching or the non-matching path. `run` receives the interned command id, the binding's precompiled frozen `args` and a reused `MatchInfo` (MEM-2, MEM-3). The package follows §3.5 and the `mem/*` lint rules apply to `keys/src/match/**`. CI checks for zero allocations over 10k synthetic keystrokes. Target cost is under 2 µs per keydown.

### 11.6 Attaching to the editor or any DOM target
- **Generic**: `attach(keymap, element | window, { context, run, capture?, editableTargets? })` registers `keydown` and `keyup` listeners. It **always ignores** `isComposing` and keyCode 229 events, so IME is never broken. By default, unmodified printable keys are never consumed in editable targets unless a binding in that scope names them explicitly, so typing keeps working. A match calls `preventDefault` and `stopPropagation`, configurable per binding.
- **Editor adapter** (`@glyphpad/keys/editor`, an optional subpath with a type-only peer dependency on `glyphpad`):
  - It plugs into `inputHooks.keydown` / `keyup` rather than adding its own listener, which gives deterministic ordering with the core's IME handling.
  - It maps `view.context` slots straight into the keymap's context slots, subscribing for changes so there's no per-keystroke lookup.
  - Its default `run` is `view.exec`, and it fills `editorFocus` / `editorTextFocus` automatically.
  - Several editors on a page each get their own scope.
- *As built (M4):*
  - `attach(keymap, target, options)` returns `detach`; a `focusout` cancels a pending sequence. `createDispatcher(keymap, options)` is the same matcher without listeners, for hosts that deliver events themselves.
  - The adapter is `keymapHooks(keymap, options)`, passed to `inputHooks.of(...)`. Its default `run` is `view.exec`, and it reads `view.context`, where the core already maintains `editorFocus` / `editorTextFocus`.
  - In development, a dispatcher warns about when-clause names its context doesn't declare, suggesting the closest declared name.
  - Deferred: the `editableTargets` rule (every match is already an explicit binding; an unmatched printable key after a chord prefix is swallowed, or replayed with `onUnmatched: 'replay'`), the shipped JSON schema for keybindings, and display through `navigator.keyboard.getLayoutMap()`.

## 12. Demo editor app (`apps/demo`)

The demo app combines the core and `@glyphpad/keys` into a VS Code-like editor. It is both the showcase and the end-to-end test bed.
- **Stack**: Vite with vanilla TypeScript, so it shows framework-agnostic use; it's deployed to the docs site. It is a private workspace package and isn't published to npm (D20).
- **Keymap**: `vscode-keymap.ts` ships about 180 bindings mirroring VS Code defaults per platform (mac / win / linux). It covers multi-cursor, line operations, comments, folding (`mod+k mod+0`…), search, zoom, and Escape via `editor.cancel`. Tab is bound to `indentOrInsertTab` with `when: '!tabFocusMode'`, and `ctrl+m` to `editor.toggleTabFocusMode`. It's loaded as JSON-compatible data so users can paste their own `keybindings.json` over it in a user layer.
- **Features**:
  - Command palette (`mod+shift+p` / `F1`) built from `view.commands.list()` with shortcuts from `keymap.lookup`.
  - Keybinding editor: search, record, conflict warnings, and export to JSON.
  - Open and save files (File System Access API, with drag-and-drop as a fallback); language and theme switchers; font size; a large-file generator (1M lines, 5 MB single line).
  - Performance HUD from `view.stats`, including per-render-pass timings.
  - Plugin showcase: breakpoint gutter, trailing whitespace, hover tooltip, and a **motion-blur toggle** (§7.5.7).
- **As a test bed**: Playwright end-to-end suites (mouse matrix, keymap behavior, IME, accessibility, performance) run against the demo build.
- *As built (M4):* `apps/demo/src/keymap/vscode-keymap.ts` holds 75 bindings for editing and navigation, with per-platform keys (macOS, Windows and Linux differ for word motion, line copy, cursor add and redo). An `unboundCommands` table lists the 30 public commands left unbound with a reason, for example the clipboard, which stays on the native `copy` / `cut` / `paste` events. The palette is its own inner keymap scope for its arrows, Enter and Escape. A hint in the demo toolbar shows a pending chord. A user layer loads from `localStorage` (`glyphpad.keybindings`, keybindings.json format); the keybinding editor that writes it comes later.
- *As built (M6c):* the demo runs on `basicSetup`. The keymap has 100 bindings: the search keys (Ctrl+F, Enter and Shift+Enter in the search input, Escape, F3, the Alt toggles) and `mod+k mod+s` joined; folding and zoom keys wait for those features, which is why it isn't at 180. The keybinding editor (`mod+k mod+s` or the palette) lists every command with its bindings, searches by title, id or key, records a key into the user layer (changing a default adds the VS Code `-command` removal), warns about conflicts from `keymap.conflicts()`, and exports keybindings.json; the user layer is saved to `localStorage` as before. The plugin showcase adds toolbar toggles for a breakpoint gutter, trailing whitespace and a hover tooltip, next to the motion-blur toggle; each is a compartment, so it switches without rebuilding the view. Not built yet: file open and save, the language switcher, and per-pass timings in the HUD.

## 13. Input and IME

### 13.1 Hidden textarea
- A single `<textarea>` with `opacity: 0` and `caret-color: transparent`, not `display: none`. It is positioned **at the main cursor** so OS IME candidate windows and the emoji picker appear in the right place.
- It holds a **context window** of real text (the current line ± a few lines) with the selection mirrored, so autocorrect, dictation, macOS accent long-press and diff-based Android keyboards work. Changes are reconciled by diffing the textarea value before and after `input`.
- Events: `beforeinput` is preferred because its `inputType` gives intent. `input` is the fallback, and `composition*` drives IME. `keydown` / `keyup` go only to `inputHooks` (§8.3); the core resolves no key bindings itself.

### 13.2 IME composition
- During composition, the composing text is drawn inline with an underline decoration; it is transient and not in history.
- `compositionend` commits one transaction (`'input.type.compose'`).
- *As built (M3):* the preview is applied as real document changes annotated `Transaction.composition`, which history ignores, so other plugins see the composing text where it will land. On `compositionend` the preview is reverted (also annotated) and the composed text is committed as one `input.type.compose` transaction, giving one undo step. A foreign transaction during composition first commits at the main cursor, and the composition then continues on the new state. The underline is a text-layer rect in the theme's `composition` color.
- With multiple cursors, composition happens at the main cursor and the committed text is replicated to the other cursors on commit.
- Quirks to cover: no reliable key codes on Chrome Android (use the textarea diff), Safari's composition event order, and Firefox firing `compositionend` before the final `input`.

### 13.3 Native-intent baseline (no binding layer attached)
- The `inputIntents` facet maps `beforeinput` intent types to commands (defaults in §8.3), which keeps typing, Enter, Backspace, word deletion and platform undo working. These are the platform's editing semantics, not key bindings: the browser decides which keys produce them.
- **Selection reconciliation**: when the textarea's own selection moves because of an unbound arrow key, a screen reader, or mobile caret handles, a `selectionchange` on the textarea is mapped into the editor selection and the context window re-centres. When a binding layer handles a navigation key and calls `preventDefault`, no native movement happens and there is nothing to reconcile.
- A host can opt out completely (`inputIntents.of(null)`, `nativeSelectionSync: false`) for full control, for example in a modal vim mode.
- *As built (M3):*
  - **Context window:** the textarea holds the selection's lines ±2 and at most ±1000 characters. A selection over 20,000 characters is represented by a selected placeholder, and select-all inside the window, when the window isn't the whole document, means select-all of the document. While the document is unchanged and the selection stays inside the window with a line of margin, only the selection is synced, which keeps the native goal column for up and down.
  - **Asynchronous `selectionchange`:** Chromium delivers it after the next key can already be in flight, so keydown, beforeinput, compositionstart, copy and paste each reconcile the native selection first.
  - **Platform undo:** with every edit prevented, the textarea's native undo stack stays empty and the browser fires no `historyUndo` / `historyRedo`. After each write while focused, the core runs `execCommand('insertText')` twice, replacing the last character with itself, then `execCommand('undo')`. The value doesn't change and the stack holds one undo and one redo entry, so both intents fire and are cancelable.
  - **Placement:** the textarea sits at the window's first position with the editor's font and line height, so IME candidate windows follow the cursor.

## 14. Clipboard
- `copy`, `cut` and `paste` events on the focused textarea, which holds a non-empty selection whenever the editor does.
- Formats written: `text/plain` (ranges joined with `\n`), optional `text/html` with highlighting colors and the monospace font (for pasting code into docs or chat), and a private `web application/x-glyphpad` payload with the ranges, where custom `ClipboardItem` formats are supported.
- **Multi-cursor paste**: if the clipboard holds N ranges and there are N cursors, one range goes to each cursor; otherwise the full text goes to every cursor.
- With an empty selection, copy takes the whole line, and a later paste inserts it as a line above (configurable).
- Programmatic `copy` / `paste` commands use `navigator.clipboard` where permission allows.
- *As built (M3):* `text/plain` plus the `application/x-glyphpad` payload on `copy` / `cut` events; the payload of this page's last copy is also remembered, for the async Clipboard API, which can't write custom formats. `text/html` is deferred to highlighting (M7). Line-wise cut merges adjacent lines and takes the preceding line break for the last line.

## 15. Accessibility
- The textarea carries `role="textbox"`, `aria-multiline="true"`, `aria-label` and `aria-roledescription="code editor"`. Because it holds real text around the cursor and a real selection, NVDA, JAWS and VoiceOver read characters, words and lines as the cursor moves (VS Code's approach).
- An optional **full mirror mode** keeps an offscreen, virtualized DOM copy of the visible lines for browse-mode reading. It switches on with a setting or when screen-reader use is detected.
- An `aria-live` region announces cursor counts, line/column on jumps, diagnostics at the cursor, fold state, and undo/redo summaries.
- Everything works from the keyboard. In a bare core, Tab keeps its native behavior and moves focus, so focus can't be trapped. A binding layer that binds Tab to `indentOrInsertTab` should gate it on `!tabFocusMode` and bind `editor.toggleTabFocusMode`; the demo uses Ctrl-M, the VS Code convention. The accessibility test suite checks this for the demo keymap.
- `forced-colors: active` maps the theme to system colors. `prefers-reduced-motion` turns off caret blink and smooth scroll. `prefers-contrast` is honored. Zoom re-renders crisply.
- Target WCAG 2.2 AA, verified with a manual matrix: NVDA with Firefox and Chrome, JAWS with Chrome, VoiceOver with Safari on macOS and iOS, TalkBack with Chrome.

## 16. Syntax highlighting (pluggable)

```ts
interface Highlighter {
  update(state: EditorState, changes: ChangeSet): { from: number; to: number } | null; // invalidated range
  tokens(from: number, to: number): Iterable<{ from: number; to: number; scope: string }>;
  dispose(): void;
}
```
- A **theme** maps scopes/tags to `{ color, background?, fontStyle: 'normal' | 'bold' | 'italic' | 'bold-italic', underline? }`. Only the four styles from §6.1 are available; there is no per-token family or size.
- **Token output is struct-of-arrays**: adapters write `(from, to, scopeId)` through a `TokenSink` straight into chunked RangeSet arrays, with scope names interned (§3.2). The `tokens()` iterator shown above is a convenience adapter for third-party highlighters.
- **Lezer adapter** (`glyphpad/lang-lezer`): incremental reparse with `TreeFragment`s on the idle clock in time slices of 4 ms or less (§3.1), parsing up to the viewport first. The syntax tree is exposed to plugins (`syntaxTree(state)`) for folding, bracket matching, `expandSelection` and smart indent.
- **TextMate adapter** (`glyphpad/lang-textmate`): `vscode-textmate` with oniguruma WASM in a Web Worker. It caches the rule stack at each line end and re-tokenizes from the first changed line until the end state matches.
- Pending tokens are kept as a `RangeSet` mapped through edits, so colors don't flash while a reparse is in flight.

## 17. Public API surface (summary)

```ts
import { EditorState, EditorView, basicSetup, commands, Compartment } from 'glyphpad';
import { lezer } from 'glyphpad/lang-lezer';
import { javascript } from '@lezer/javascript';
import { createKeymap } from '@glyphpad/keys';
import { attachToEditor } from '@glyphpad/keys/editor';

const language = new Compartment();
const view = new EditorView({
  parent: document.querySelector('#editor')!,
  state: EditorState.create({
    doc: 'const x = 1;\n',
    extensions: [
      basicSetup,
      EditorView.font({ family: '"JetBrains Mono", monospace', size: 14, lineHeight: 1.5,
                        styles: { bold: true, italic: true } }),
      language.of(lezer({ parser: javascript.parser })),
      EditorView.theme(oneDark),
      commands.of({ 'app.save': { run: (v) => (save(v.state.doc.toString()), true), title: 'Save' } }),
    ],
  }),
});

// Key bindings are optional and live outside the core:
const keymap = createKeymap({ bindings: [...myBindings, { key: 'mod+s', command: 'app.save' }] });
const detach = attachToEditor(keymap, view);   // uses view.inputHooks, view.context, view.exec

view.exec('editor.selectAll');
view.dispatch({ effects: language.reconfigure(lezer({ parser: pythonParser })) });
view.destroy();
```

- `EditorState` (immutable): `doc`, `selection`, `facet()`, `field()`, `update(spec)`, `toJSON()` / `fromJSON()` covering text, selection and history.
- `EditorView`: `dispatch`, `exec`, `commands`, `context`, `inputTarget`, `isComposing`, `hasFocus`, `state`, `focus`, `posAtCoords`, `coordsAtPos`, `scrollTo`, `scrollIntoView`, `selection` (borrowed accessor), `setSelections` / `setSelectionsFrom` / `getSelections(out)` / `selectionToJSON()`, `requestMeasure`, `holdFrames`, `capabilities`, `stats`, `on(...)`, `destroy`.
- Extension entry points: `inputHooks`, `inputIntents`, `contextKey`, `commands`, `renderPass` / `fullscreenPass` (`glyphpad/gpu`). There is no `keymap` export in the core.
- `@glyphpad/keys`: `createKeymap`, `attach`, `formatKey`, `parseWhen`, and `attachToEditor` from `@glyphpad/keys/editor` (§11).
- `createEditor(options)`: a convenience wrapper for simple embedding (doc, language, theme, font, readOnly, onChange) built on the same core.
- Every value handed to plugins is deeply read-only and, on hot or warm paths, a borrowed reused instance (§3.5). TSDoc marks these `@borrowed`.
- Stability: semver, and only package entry-point exports are public. `@microsoft/api-extractor` reports are checked in CI.

## 18. Packaging and bundle
A pnpm monorepo with three primary packages, versioned with Changesets:

| Package | Published | Contents | Depends on |
|---|---|---|---|
| `glyphpad` (`packages/core`) | npm | Editor core plus **subpath exports** (`glyphpad/search`, `glyphpad/fold`, `glyphpad/gpu`, `glyphpad/lang-lezer`, `glyphpad/lang-textmate`, `glyphpad/themes/*`) so unused features tree-shake away. No key bindings | Nothing at runtime (Lezer and TextMate packages are optional peer dependencies) |
| `@glyphpad/keys` (`packages/keys`) | npm | Standalone keybinding library, plus the `@glyphpad/keys/editor` adapter subpath | Nothing. The adapter has a type-only optional peer dependency on `glyphpad` |
| `apps/demo` | Private; deployed to the docs site | Demo editor with the VS Code keymap, command palette, keybinding editor and performance HUD | `glyphpad`, `@glyphpad/keys` (workspace) |

Framework wrappers (`@glyphpad/react`, `@glyphpad/vue`, `@glyphpad/svelte`) come later as separate packages.

- Size budgets checked by `size-limit` in CI:
  - core (state, buffer, view, renderer, input, mouse, commands, context keys) **≤ 58 KB** min+brotli. *Raised from 45 KB in M3:* M3 took the core from about 40 KB to 47.7 KB, and mangling `_` properties would save only about 1.4 KB. Mouse (M5), decorations and gutters (M6) still have to fit, so the budget is to be revisited when M6 lands. *As built (M5, Revision 11):* 52.8 KB with the gestures, box selection and touch (about +3.3 KB) and with the frame graph moved to `glyphpad/gpu` (about −4.3 KB), which leaves 2.2 KB for M6. Mangling `_` properties (about 1.6 KB, measured in M5) is held back for now. *Raised to 58 KB in M6a (Revision 12):* the extension API takes the core to 56.76 KB. Mangling plus a 56 KB budget, or moving gutter and decoration rendering into subpaths (about 54.0 KB with mangling, 55.6 KB without), were measured and not taken; `glyphpad/gutter` is 230 B against a 1 KB limit. *M8:* the stats overlay (a development aid) moved to `glyphpad/stats` (0.84 KB, 1 KB limit; `statsOverlay: true` needs its `statsOverlay()` extension), freeing about 0.6 KB for the context-loss fallback and folding;
  - core (state, buffer, view, renderer, input, mouse, commands, context keys) **≤ 64 KB** min+brotli. *Raised to 64 KB in M8:* the core reached 57.9 KB of 58 KB with the Canvas2D work, and folding's row mapping (hidden lines) takes about 0.4 KB, with soft wrap still to come in the same mapping. *Raised from 45 KB in M3:* M3 took the core from about 40 KB to 47.7 KB, and mangling `_` properties would save only about 1.4 KB. Mouse (M5), decorations and gutters (M6) still have to fit, so the budget is to be revisited when M6 lands. *As built (M5, Revision 11):* 52.8 KB with the gestures, box selection and touch (about +3.3 KB) and with the frame graph moved to `glyphpad/gpu` (about −4.3 KB), which leaves 2.2 KB for M6. Mangling `_` properties (about 1.6 KB, measured in M5) is held back for now. *Raised to 58 KB in M6a (Revision 12):* the extension API takes the core to 56.76 KB. Mangling plus a 56 KB budget, or moving gutter and decoration rendering into subpaths (about 54.0 KB with mangling, 55.6 KB without), were measured and not taken; `glyphpad/gutter` is 230 B against a 1 KB limit;
  - `glyphpad/gpu` (render-pass API, frame graph and helpers) ≤ 3 KB. *As built (Revision 10):* about 5.9 KB min+brotli (frame graph 4.7 KB, pass API 0.6 KB, `FrameInfo` 0.5 KB), in the core bundle, which took the core to 53.8 KB of its 55 KB budget. *Revision 11:* M5 would have taken the core to 57.1 KB, so the graph, `renderPass` and `fullscreenPass` moved into the `glyphpad/gpu` subpath (§7.5.1); the core keeps a one-line install hook and the stage constants that `device.render` uses. The subpath is 5.2 KB with the core external (5.99 KB after M6a added `setupDevice`, the budget check and the 2D fallback), checked against a 6 KB limit in CI; the planned 3 KB isn't realistic for the graph as built. `@glyphpad/motion-blur` is 0.9 KB, with a 2 KB budget;
  - `basicSetup` ≤ 70 KB;
  - the Lezer adapter, excluding grammars, ≤ 15 KB;
  - **`@glyphpad/keys` ≤ 6 KB**, with the editor adapter ≤ 1 KB. *As built (M4):* 5.9 KB and 217 B min+brotli. The library has about 2% headroom, so the next feature (the JSON schema or layout-map display) needs trimming or a separate subpath.
  The TextMate adapter's oniguruma WASM (about 450 KB) is lazy-loaded. The demo has its own budget for first-load JS.
- **Versioning**: `glyphpad` and `@glyphpad/keys` are versioned independently. The editor adapter declares the `glyphpad` major versions it supports, and a CI matrix runs it against the current and previous core minor versions.
- Dropping MSDF and font parsing removes the msdfgen WASM, the OpenType parser and HarfBuzz from the plan entirely.
- ESM only with `.d.ts`, `"sideEffects": false`, ES2020 target. Bundles are built with **esbuild** (a production `dist/index.js` with `__DEV__ = false`, and a `dist/index.dev.js` selected by the `development` export condition); declarations come from the TypeScript 7 native compiler (`tsc -b` with project references). size-limit reports **brotli**, not gzip, so the budgets above are checked against brotli sizes. The TextMate worker loads via `new URL('./x.worker.js', import.meta.url)` with a `workerUrl` override. No `eval`; strict CSPs need `wasm-unsafe-eval` only for TextMate. Importing doesn't touch `window`, so the package is SSR-safe.
- Browser support: the last two versions of Chrome, Edge, Firefox and Safari; iOS Safari 16+; Chrome Android. WebGL2 is required for the GL path, with Canvas2D as the fallback.

## 19. Testing strategy

Timing benchmarks (frame time, latency, GPU time, comparisons with CodeMirror 6 and Monaco) are run **by hand on one reference machine, the user's Mac, and never automatically in CI**. The **[benchmark and stress-test plan](./benchmark-plan.md)** covers them: scenario catalog, metrics, harness and input replay, profiling, local result storage, baselines and A/B runs, and noise control. The deterministic checks in the rows below (zero allocations, GL call counts, leaks, exact work counters) remain ordinary CI tests.

| Layer | Tooling | What |
|---|---|---|
| Model unit | Vitest | Piece tree, offset↔line, ChangeSet algebra, selection normalization, history grouping |
| Property-based | fast-check | Random edits against a string model; invert/compose laws; undo∘redo identity; decoration mapping |
| Commands (headless) | Vitest on `EditorState` | Every built-in command against golden before/after states, with `\|` cursor markers in fixtures, including multiple cursors |
| Grid layout | Vitest | Tabs, wide characters, combining marks, control-character placeholders, column↔offset maps, soft wrap, folds |
| Mouse | Playwright (`click({clickCount})`, modifiers, `mouse.down/move/up`, wheel) | Full gesture matrix from §9.2, box selection over tabs and CJK, autoscroll, drag-move, scrollbar drag, overview ruler clicks |
| Plugin API | Vitest + Playwright | Lifecycle order, compartment reconfigure, error isolation (a throwing plugin gets disabled), teardown leaves no listeners or DOM, gutter/overlay positioning while scrolling |
| Input hooks and native baseline | Vitest + Playwright | Hook order and `true`-means-handled semantics; hooks never see IME keydowns unless opted in; with no binding layer, typing, Enter, Backspace, arrows (selection reconciliation), undo and Tab-moves-focus work; `inputIntents` overrides |
| Action audit | Vitest + api-extractor | Every demo keymap binding resolves to a public command; a coverage report lists unbound commands, which must be bound or allow-listed; no `keymap` export in the core |
| `@glyphpad/keys` unit | Vitest + fast-check | Parser (keys, platforms, `[Code]`, sequences, when-clauses), precedence and fall-through, chord and ambiguity timeouts, unbind rules, conflict detection, reverse lookup and formatting; when-clause bytecode VM against a reference interpreter on random expressions |
| `@glyphpad/keys` layouts | Playwright plus synthetic events with recorded layouts | US, German, French AZERTY, Russian, Hebrew and Japanese; macOS Option characters; Windows AltGr; dead keys; `dispatch: 'code'` mode |
| `@glyphpad/keys` performance | Benchmark plus CDP heap sampling | Zero allocations over 10k keystrokes (matching and non-matching); under 2 µs per keydown with 2,000 bindings |
| GPU render passes | Playwright with SwiftShader screenshot tests in CI, plus an optional manual real-GPU pass on the reference Mac at milestone exits; GL call spy | **Zero overhead**: no offscreen target or extra draw calls when no pass is enabled (asserted with a GL spy); ordering by stage, `order` and precedence; lazy `setup` and automatic disposal; context loss with passes (`WEBGL_lose_context`); shader error isolation falls back to the direct path; Canvas2D ignores passes and emits `renderpassunsupported`; per-pass budget accounting; motion blur golden screenshots at injected velocity, crisp final frame |
| Demo end to end | Playwright against the demo build | The VS Code keymap behaves like VS Code on mac, win and linux profiles (a table-driven suite of about 180 cases); command palette; keybinding editor conflict warnings; motion-blur toggle |
| Rendering | Playwright screenshot diff (pixelmatch), SwiftShader screenshot tests in CI, plus an optional manual real-GPU pass on the reference Mac at milestone exits | Font sizes and DPRs, four styles, emoji, selections, decorations, gutters, scrollbars |
| Input/IME | Playwright (CDP `Input.imeSetComposition`) plus a manual Safari/Firefox/mobile matrix | Composition, dead keys, autocorrect diffs, paste formats |
| A11y | axe-core plus per-release manual screen-reader checklists | Roles, announcements, keyboard-only operation |
| Performance (local benchmarks, not CI) | `pnpm bench` harness: Playwright + CDP on the reference Mac, results tracked locally ([benchmark plan](./benchmark-plan.md)) | 100 MB load, 5 MB single line, keystroke-to-paint p95, scroll fps, 10k-cursor edits, GPU memory |
| Frame budget | Timings: `view.stats` per-stage timings in local benchmark runs, optionally with 4× CPU throttling. CI: deterministic frame-scheduling tests | Steady-state frame ≤ 4 ms CPU and each stage within budget (§3.1), checked locally; no frame scheduled when idle and input bursts coalescing into one frame, checked in CI |
| Allocation / GC | Chrome tracing via CDP (GC events, heap sampling) | Zero allocations over 600 steady-state frames; under 10 KB per keystroke; no major GC in a 5-minute typing script (§3.4) |
| Memory discipline (§3.5) | oxlint `mem/*` rules, `expect-type`, Vitest, CDP heap sampling, production bundle inspection | Lint on all three packages; `IsDeepReadonly` checks on plugin-facing types; identity tests for reused instances; dev mutation and stale-borrow errors; pool leak and double-release errors; zero-allocation keystroke path (keys to `exec`); no dev-check code in production bundles |
| Struct-of-arrays containers | Vitest + fast-check | Chunked line table, RangeSet chunks and SelectionSet against naive object models through random edits; plugin columns stay aligned; borrowed views throw after their frame (dev) |
| Fuzz | In-browser random commands, mouse and keys | Crashes, textarea/model desync, GL errors |
| Packaging | publint, arethetypeswrong, size-limit, smoke apps (Vite, Next.js, webpack) | Exports, types, worker loading |

## 20. Milestone plan

Each milestone ends with a demo page and green CI gates. The riskiest unknowns, which are now atlas crispness, IME and scrolling at extreme document sizes, are covered first.

**M0 — Foundations and spikes**
- Monorepo, CI, size-limit, and Playwright with SwiftShader.
- Spikes to settle the open decisions: bitmap atlas compared side by side with DOM text at 11–16 px across DPRs (D2); custom scrollbars with 10M lines and trackpad feel (D10); textarea IME on Chrome, Safari and Android; piece tree versus rope benchmark (D1).
- Spike the frame scheduler and the struct-of-arrays containers: measure the chunked line table at 10M lines, RangeSet chunk mapping, and per-stage timings in a skeleton frame loop (D16).
- Exit: written decisions on D1, D2, D10 and D16, backed by data.
- *Status (Revision 5):* done. D1, D2, D10 and D16 are decided in §22. Not testable in the headless container and still owed as manual checks: trackpad scrolling feel (D10), textarea IME on Safari and Android, and real-IME `keydown` 229 sequences (CDP composition sends none). The benchmark plan's `packages/bench` harness, tinybench micro suite and run records are not built yet; the spikes are scripts under `spikes/` that write JSON results.

**M1 — Model, data containers and command core**
- Memory-discipline infrastructure first (§3.5): the `lint-plugin-glyphpad-mem` rules (oxlint), `Readonly*TypedArray` types, the `__DEV__` Proxy / copy-compare borrow checker, generational handle pools, the frame arena, and pool statistics. The keys package adopts the same lint config from its first commit.
- Struct-of-arrays foundations: growable TypedArray pools, the chunked line table with plugin columns, the RangeSet chunk structure, the struct-of-arrays `SelectionSet`, the style and scope interning tables, and the borrowed read-only view mechanism.
- `TextBuffer`, `ChangeSet`, `Transaction`, `EditorState`, history, Facet/StateField/StateEffect/Compartment, `StateCommand` infrastructure, and headless versions of the selection, motion and editing commands (`selectAll`, `selectLine`, `moveLineUp`, …).
- Exit: property tests and command fixtures green, including the struct-of-arrays container tests; a headless editor passes the fuzzer against the string model.
- *Status (Revision 6):* done.
  - **M1:** the memory-discipline infrastructure, the struct-of-arrays foundations, `TextBuffer`, `ChangeSet`, `SelectionSet`, `Transaction` and `EditorState`.
  - **M1b:**
    - **State and history:** Facet/StateField/StateEffect/Compartment/Prec, and history with selection history.
    - **Commands:** `StateCommand`, the registry facet, and 67 headless `editor.*` commands. These cover selection, motion with `cursorMove({to, count, select})`, editing and history.
    - **Fixtures:** the commands have fixtures in a `|`/`^` cursor notation.
    - **Exit fuzzer:** random command sequences on a headless editor must match a string model, and full undo/redo must round-trip.
  - **Deferred, with the owning milestone:**
    - **View and clipboard commands (M3):** paging, scrolling, clipboard, search, folding and the `type`/`cancel` intents need a view or the M3 input layer.
    - **Bracket matching (M5):** `cursorMatchingBracket` is a plain scan until tree-based matching.
    - **Wide characters (M2):** goal columns count East Asian wide characters as one cell until M2's width table.
  - **Benchmark hooks (M2):** the benchmark plan's §4.6 hooks (test clock, per-frame counters) are M2 frame-loop work. The D16 spike already uses the counter layout, and `Transaction.time` is the history side of the test clock.

**M2 — Frame loop and grid rendering MVP**
- The event, frame and idle schedulers with the full stage pipeline, double-buffered dirty sets, per-frame sampling of continuous input, `view.stats` and the dev overlay.
- **Device/Surface split from day one (§7.6)**: the renderer is written as `device.render(surface)` with a private Device per editor. The page-level `FrameScheduler` runs one requestAnimationFrame callback for all editors, each Surface has its own VAOs, and state is re-applied at every Surface boundary.
- Font metrics and monospace check, bitmap glyph atlas (regular style), grid layout (tabs, wide characters, control characters), struct-of-arrays row table, instanced cell renderer with separate attribute streams, row-slot dirty uploads with merged runs, vertical and horizontal virtualization, custom scrollbars, and wheel/trackpad scrolling.
- Exit: a 1M-line file and a 5 MB single-line file both scroll at 60 fps within the 4 ms CPU budget; the zero-allocation frame test and screenshot goldens are green.
- **Status (Revision 7): built.** In headless Chrome 157 (SwiftShader, lockstep test clock, no CPU throttling), a 1M-line file and a 5 MB single line each scroll for 600 frames at p95 0.1 ms per frame (the timer's resolution). The zero-allocation scroll test, five screenshot goldens (DPR 1 and 2, light and dark), GL-upload counts, context loss and restore, a shared Device with two Surfaces and the long-line window are in `pnpm test:browser` and CI. The demo (`apps/demo`) renders the three test documents with themes and the stats overlay. Deferred to the milestones that list them: overlay presentation and the device budget's fair scheduling (M8), the Canvas2D fallback (M8), LRU atlas eviction (M9), Ctrl-wheel zoom (M8), auto-hiding scrollbars, bold and italic (M7), and Hangul and Indic clustering. Throttled-CPU numbers come with the benchmark harness.

**M3 — Input, hooks and command surface (no keymaps)**
- Hidden textarea, IME, the native-intent baseline (`inputIntents`, selection reconciliation), `inputHooks` (keydown/keyup, beforeinput, composition, focus), context keys, `view.exec` over the M1b state-level registry, the view-level part of the §10 catalog (paging, scrolling, `type`, `cancel`; the headless commands and `cursorMove` exist since M1b), clipboard (plain text plus line-wise copy), IME composition as one undo group, and caret rendering.
- Exit: a bare editor with no binding layer supports typing, editing and undo in all target desktop browsers; the Chromium IME suite and the input-hook tests are green.
- **Status (Revision 8): built, Chromium only.** In headless Chromium 159, the browser suite types, deletes, moves with native arrows (keeping the goal column), and runs platform undo and redo with no binding layer; composes IME text through CDP (preview underline golden, one undo step, replication to secondary cursors); exercises `inputHooks` consumption, disabled intents and `view.exec`; copies, cuts and pastes, including line-wise and multi-range; selects by click, shift-click and drag; and checks caret and selection goldens, focused and unfocused, at DPR 1 and 2. The zero-allocation scroll test now runs with focus, a blinking caret and three selection ranges. The demo types with history. Deferred: Firefox and Safari runs (with the cross-browser CI matrix), the composition quirks of Safari, Firefox and Android, `text/html` copy (M7), and the gesture matrix beyond click and drag (M5).

**M4 — Keybinding library and demo app shell**
- `@glyphpad/keys` has no dependency on the editor, so it can be built **in parallel from M1** by a separate engineer. This milestone integrates and finishes it: parser, compiled state machine, when-clause bytecode VM, layout-independent matching, chords and sequences, scopes and precedence, conflict detection, `lookup` / `formatKey` / `record`, and the `@glyphpad/keys/editor` adapter.
- `apps/demo` shell: editor plus keys plus a first pass of `vscode-keymap.ts` covering editing and navigation, and a command palette.
- Exit: the keys unit, layout and zero-allocation suites are green, and the first action audit report shows no binding targeting a non-public command.
- **Status (Revision 9): built.**
  - **Keys package:** 55 unit tests cover syntax, when-clauses, precedence and fall-through, unbinding, layouts (QWERTZ, Cyrillic, dead keys, macOS Option, AltGr, `[Code]`, `dispatch: 'code'`), chords, ambiguity timeouts, taps, utilities, `attach` and the adapter. The zero-allocation check reads 0 B over 10,000 keystrokes.
  - **Action audit:** the test in `apps/demo/test/keymap.test.ts` finds no binding with a non-public id, every public command bound or allow-listed with a reason, and no conflicts on any platform.
  - **Demo:** a browser test drives the demo build. It covers multi-cursor typing with Ctrl+D, Escape, undo, line move, copy and delete, a chord with its pending hint, line comments, word motion, the palette (F1, filter, Enter, shortcut display, Ctrl+Shift+P, Escape), and Tab with tab-focus mode.
  - **Deferred:** folding, search and zoom bindings (with those features), the keybinding editor, and about 105 more bindings toward the 180 of §12. Also deferred are the items listed under §11.6.

**M5 — Mouse and multiple cursors**
- Full gesture matrix from §9.2: click, shift-click, drag with autoscroll, double/triple-click with drag extension, Alt-click add/remove, Alt-drag, box selection (mouse and keyboard), drag-and-drop move/copy, gutter line selection, context menu event, and touch handles. Also the multi-cursor commands (`selectNextOccurrence`, `addCursorAbove/Below`, `splitSelectionIntoLines`) and multi-cursor paste distribution.
- The demo keymap gains the multi-cursor and box-selection bindings.
- Exit: the Playwright mouse matrix is green and a VS Code multi-cursor parity checklist passes in the demo.
- **Status (Revision 11): built, Chromium only.**
  - **Mouse matrix:** the `mouseMatrix` browser test drives real mouse events. It covers:
    - click, shift-click and drag
    - double- and triple-click, and dragging after them by words or lines, in both directions
    - Alt-click to add a cursor and to remove one, and Alt-drag to add a range
    - Shift+Alt+drag and middle-button box selection, including lines shorter than the box, and a mouse box grown from the keyboard
    - drag-and-drop move (one undo step) and Ctrl copy, a drop inside the selection, and a click inside it
    - gutter click and drag, right-click and the `contextmenu` event
    - autoscroll that speeds up with distance
  - **Touch:** the `touch` test covers tap, long-press with handles (checked against a golden), handle drag, the handles hiding, and panning with inertia that stops.
  - **Parity checklist:** `demoMultiCursor` passes 16 VS Code multi-cursor items in the demo. They are Ctrl+D, Ctrl+K Ctrl+D, Ctrl+Shift+L, Ctrl+F2, typing and one undo, Escape keeping the primary cursor, Shift+Alt+Up/Down, editing at every cursor, Ctrl+U, Alt+click add and remove, the box with Ctrl+Shift+Alt+Right and typing into it, Shift+Alt+I, distributed paste, double- and triple-click, and drag-move with undo.
  - **Commands:** `skipOccurrence`, `addCursorsToLineEnds` and the six box commands are new; multi-cursor paste distribution was already in M3.
  - **Deferred:** Firefox and Safari runs, `mouseSelectionStyle` (M6), real gutters (M6), drag and drop across applications, the touch magnifier and teardrop handles, and tree-based bracket matching (M7, with syntax trees).

**M6 — Extension API, GPU passes and built-ins**
- ViewPlugin lifecycle, error isolation and teardown; numeric builders (`RangeSetBuilder`, `SelectionBuilder`, `view.styles.intern`), plugin line columns and `renderLayer`.
- **GPU extension point (§7.5)** *(pulled forward and built in Revision 10; `setupDevice`, the Canvas2D fallback hook, `autoDisable`, the GPU allowance check and GLSL line mapping followed in M6a, Revision 12; the motion-blur toggle is already in the demo)*: frame graph with direct-to-canvas fast path, scene target and ping-pong pool, `renderPass` / `fullscreenPass`, `FrameInfo` uniform block, `holdFrames`, per-pass budget accounting, Device-scoped (`setupDevice`) versus Surface-scoped (`setup`) pass resources with `io.viewport` and `surfaceOrigin`, and the motion blur example.
- All five decoration kinds; gutters (line numbers, fold, diff); overlays/tooltips and panels; DOM event handlers, input handlers, transaction filters, `mouseSelectionStyle`; overview ruler facet. Rebuild the built-ins on this public API: active line, bracket matching, auto-close, search/replace panel, occurrence highlighting, indent guides, whitespace rendering, and `basicSetup`.
- The demo keymap is completed (about 180 bindings, including search, fold and zoom), along with the keybinding editor and the plugin showcase with the motion-blur toggle.
- Exit: example plugins from §8.8 work as documented; the plugin API, GPU pass and action audit suites are green (no unbound public command without an allow-list entry); api-extractor's first API reports for `glyphpad` and `@glyphpad/keys` are reviewed.
- M6 ships as three stacked PRs: **M6a** (extension API core and the GPU leftovers), **M6b** (the built-ins, in subpaths: active line, bracket matching, auto-close, search/replace, occurrence highlight, indent guides, whitespace, `basicSetup`, tooltips, panels) and **M6c** (demo bindings, keybinding editor, plugin showcase, api-extractor reports).
- **Status (Revision 12): M6a built, Chromium only.**
  - **Extension API:** `ViewPlugin` lifecycle with error isolation (`exceptionSink`, `logException`), the facets listed in Revision 12, mark and line decorations, gutters with `lineNumbers()` (used by the demo), and the public `plugin()`, `requestLayers()`, `visibleLines`, `capabilities.gpuPasses` and `passEvent`.
  - **GPU leftovers:** `setupDevice`, the Canvas2D fallback hook, the GPU allowance check, `autoDisable` and GLSL line mapping (§7.5.5, §7.5.6).
  - **Tests:** unit tests in `packages/core/test/extension-api.test.ts`; browser tests `extensionGoldens` (goldens at DPR 1 and 2), `pluginLifecycle`, `domAndInputHandlers`, `passExtras` and `zeroAllocExtensions`. `zeroAllocBlur` runs with a larger GPU allowance, because SwiftShader keeps the blur over 2 ms, and optimizes only after the first per-pass GPU timing has landed.
  - **Sizes:** core 56.76 KB of 58 KB, `glyphpad/gpu` 5.99 KB of 6 KB, `glyphpad/gutter` 230 B of 1 KB (§18).
  - **Deferred:** widget, replace and block decorations (M8), tooltips and panels (M6b), the overview ruler, and the rest of the M6b and M6c items above.
- **Status (M6b): built, Chromium only.** The built-ins listed in §8.9, tooltips and panels (§8.6), and `basicSetup`, which the demo now uses. Tests: `packages/core/test/builtins.test.ts` and `search.test.ts`; browser tests `builtinGoldens` (goldens at DPR 1 and 2), `closeBracketsTyping`, `searchPanel`, `hoverTooltips`, `zeroAllocBuiltins`, and search and auto-close checks in `demoKeymap`. Sizes with the core external: active line 246 B, brackets 1.5 KB, occurrences 672 B, indent guides 517 B, whitespace 571 B, panel 0.7 KB, tooltip 1.3 KB, search 4 KB, `basicSetup` 6.3 KB; the core is unchanged at 56.8 KB. Deferred: folding and its gutter (with M7 trees and M8 replace decorations), the diff gutter, the overview ruler, and the read-only toggle.
- **Status (M6c): built.** Demo bindings, the keybinding editor and the plugin showcase (§12, as built). API reports: `pnpm api` (`scripts/api-report.mjs`, api-extractor 7.60) writes `packages/*/etc/<entry>.api.md` for every entry of `glyphpad` and `@glyphpad/keys`, and CI fails when a report differs from the built API, so API changes show up in review. First review of the reports:
  - `glyphpad` exports about 400 declarations, and about 230 have no TSDoc yet; the extension API, the built-ins and `@glyphpad/keys` are mostly documented, the struct-of-arrays and rendering internals mostly aren't.
  - Members meant to be internal leak into the public types: `EditorView` has about 25 `_`-prefixed members (`_runFrame`, `_passEmit`, `_handleInput`, …), and so do `ContextKeys`, `FrameScheduler`, `Surface` and the pools. Some are tagged `@internal`, but the build doesn't strip them. Fixing this (`stripInternal`, with the subpaths reaching internals through an internal entry) is a change for before the API freeze in M9.
  - Rendering and memory classes (`Surface`, `GpuDevice` internals, `InstanceStreams`, `RowTable`, `FrameArena`, …) are exported from the main entry for tests and benchmarks; they are candidates for a `glyphpad/internal` subpath.

**M7 — Syntax highlighting and font styles**
- Highlighter interface, themes, bold/italic/bold-italic atlas styles with overhang handling, Lezer adapter (incremental, time-sliced, `syntaxTree` for plugins), syntax-aware commands (`expandSelection`, folding, smart indent), and the TextMate worker adapter.
- Exit: a 10 MB JS file is highlighted with no regression in keystroke p95 (< 8 ms).
- **Status (M7): built, Chromium only, except syntax folding.**
  - **M7a** (`glyphpad/highlight`, `glyphpad/lang-lezer`, `glyphpad/themes/dark` and `light`): the highlighter interface with interned scope ids, a `TokenWindow` over the viewport ±100 lines that is mapped through edits and rebuilt when tokens arrive, syntax themes resolved by dotted prefix, and the Lezer adapter (incremental, 3 ms synchronous budget per transaction, the rest on the idle clock, and a ranged parse of the visible lines when the viewport is far past the main parse). Exit criterion: keystroke p95 3.5–3.7 ms on the 10 MB JavaScript document (headless Chromium, SwiftShader).
  - **M7b**: bold, italic and bold-italic glyphs keyed by style in the atlas, from the four faces of the font family (synthesized by the browser when a face is missing); italic overhang draws into the slot padding.
  - **M7c**: `editor.expandSelection` / `editor.shrinkSelection`, an `indentService` facet used by `insertNewlineAndIndent` with a tree-based service from `lezer()`, and a `bracketMatcher` facet that ignores brackets in strings and comments.
  - **M7d** (`glyphpad/lang-textmate`): `textmate({ scopeName, grammar, grammars?, workerUrl?, wasmUrl?, createWorker? })`. The worker (`lang-textmate.worker.js`, self-contained with vscode-textmate and vscode-oniguruma, 22.5 KB brotli plus `onig.wasm`, 473 KB, loaded by the worker) keeps the rule stack at each line start, retokenizes from the first changed line until a line ends in its old state, and keeps tokenizing the rest of the document in 8 ms slices. The main side sends edits as whole lines with a document version, asks for the lines around the viewport, and drops tokens of older versions; lines more than 2,000 past the tokenized ones are first guessed from the initial state. Token scopes are the TextMate stack without the root and `meta.*` scopes, space-separated, so themes resolve them like Lezer scopes; both themes gained TextMate names (`storage`, `entity.name.function`, `support.type`, `constant.numeric` and so on), and the Lezer operator-keyword scope is now `keyword.operator.word`, so `keyword.operator` takes the operator color.
  - **Tests:** `highlight.test.ts`, `atlas-styles.test.ts`, `syntax-commands.test.ts`, `textmate.test.ts` (the tokenizer and worker session run in Node with the real WASM and the Python grammar from `tm-grammars`); browser tests `highlightGoldens`, `fontStyleGoldens` and `textmateGoldens`. The demo has a Python sample highlighted by the TextMate grammar.
  - **Sizes:** `glyphpad/highlight` under 2 KB, `glyphpad/lang-lezer` under 15 KB, `glyphpad/lang-textmate` 1.4 KB of 2 KB, the worker 22.5 KB of 30 KB (§18).
  - **Deferred:** syntax folding moves to M8 with the folding UI, since the view can't fold lines yet; one worker per view (a shared worker for many editors is an M9 tuning item).

**M8 — Accessibility and robustness**
- Screen-reader textarea context, full mirror mode, live region, forced colors and reduced motion, soft wrap, folding UI, block widgets, context-loss recovery (core and plugin passes), Canvas2D fallback (passes skipped), and zoom.
- **Shared-Device mode (§7.6)**: `GpuDevice.create({ shared: true })`, the device budget and fair scheduling, copy presentation (`drawImage`, with a `bitmaprenderer` variant), an overlay-presentation option, Device-wide atlas sharing with cross-Surface eviction, staggered multi-Surface context-loss restore, `maxSurfacesPerDevice` and Device groups, and per-document Devices inside iframes.
- **Status (M8, part 1): built.** Zoom: `view.fontSize`, `setFontSize` (clamped to 6–72 px, re-measures the font and rebuilds the atlas), `baseFontSize`, the `zoomIn` / `zoomOut` / `zoomReset` view commands (bound in the demo to Mod-= / Mod-- / Mod-0), and Ctrl-wheel zoom with `wheel: { zoom: true }` (one step per 50 px of wheel delta). Forced colors: while `(forced-colors: active)` matches, the theme's surface, text, selection and gutter colors come from the system colors (`systemColors` in the theme module), and `theme` listeners fire when the mode changes. Screen readers: the textarea has `role="textbox"`, `aria-roledescription="code editor"` and the `ariaLabel` config. The `glyphpad/announce` subpath (in `basicSetup`, 0.7 KB) adds a polite live region that announces undo and redo, cursor-count changes, and the line, column and text after search and command jumps; `announce(view, text)` lets plugins use it. Tests: browser tests `zoom` and `accessibility`. Still to do in M8: reduced motion, soft wrap, folding UI and block widgets (after M7 trees), full mirror mode, the Canvas2D renderer, and shared-Device mode.
- **Status (M8, Canvas2D renderer): built, Chromium only.** `glyphpad/canvas2d` (2.9 KB of a 3 KB budget): `Canvas2DDevice` behind the same Device / Surface split as `GpuDevice` (both implement the core's `RenderDevice`), `canvas2d()`, which provides the `canvas2dRenderer` facet so a view falls back by itself when WebGL2 is unavailable (`basicSetup` includes it), the `renderer: 'auto' | 'webgl2' | 'canvas2d'` view option, and `createDevice()` for shared pages. It draws from the same CPU-side data the GL path uploads: the atlas keeps whole page layers as canvases (1024 px pages), monochrome glyphs are tinted once per (glyph, color) into a cache, and each row slot's glyphs are drawn once into a row bitmap that is blitted every frame, so scrolling costs one `drawImage` per visible row. Plugin GPU passes are skipped and only their `fallback2d` runs. *Measured* (headless Chromium, software raster, 1200×800 CSS px at DPR 2, scrolling 37 px per frame): p50 4.0 ms, p95 6.2 ms per frame, against 0.1 ms on WebGL2 (SwiftShader). Differences from GL: no coverage gamma, so text is a little lighter on dark themes. Tests: browser tests `canvas2dRenderer` (each document drawn by both renderers and compared, goldens at DPR 1 and 2, automatic fallback with `getContext('webgl2')` returning null, passes skipped) and `canvas2dScroll` (timing, reported only). The core is 57.92 KB of 58 KB with the hooks it needs.
- **Status (M8, context-loss fallback): built.** A `GpuDevice` counts its losses, and the third within a minute sets `device.failed` (§7.6.4). A view whose state has `canvas2d()` then moves to `device.fallback`, one Canvas2D Device per failed Device (shared when the failed one was), so the views of a shared Device stay on one Device; a private view gets a fresh canvas, since a canvas that has had a WebGL context can't give a 2D one. Views fire `contextlost` and `contextrestored` events. The stats overlay moved to `glyphpad/stats` to make room: the core is 57.61 KB of 58 KB. Test: browser test `contextLossFallback` (a private view and two shared views each lose the context three times, stay on WebGL2 after two, then render with Canvas2D within 0.5% of the WebGL2 image, with both shared views on one Device and the events counted).
- **Status (M8, Device sharding): built.** `maxSurfacesPerDevice` (default 64) on `GpuDevice` and `Canvas2DDevice` options: a view given a full shared Device moves to the next Device made with the same options, so one context loss reaches at most that many editors. `GpuDevice.create({ group })` returns the group's live Device in the page. Restore order is the page scheduler's (focused first, then round-robin over visible Surfaces under the device budget), so a restore re-lays out a few Surfaces per frame. Test: browser test `manySurfacesContextLoss` (50 editors on two Devices of 25; losing one context leaves the other Device's editors alone; the 25 restore over 11 frames of 1 to 4 Surfaces each, and render as before).
- **Status (M8, overlay presentation and B8): built.** `glyphpad/overlay` (0.7 KB, 1 KB limit): `OverlayDevice.create()` is a shared `GpuDevice` that draws into one fixed, full-viewport, `pointer-events: none` canvas (`preserveDrawingBuffer`, so only dirty editors draw). Each Surface is drawn at its measured rectangle; page scroll, resize and a Surface changing size or detaching clear the canvas, re-measure and redraw every editor. *Changed assumptions:* overlay views don't run plugin GPU passes (`view.capabilities.gpuPasses` is false), since the frame graph in `glyphpad/gpu` (5.99 KB of 6 KB) assumes a Surface at x = 0; `maxSurfacesPerDevice` doesn't apply (one page canvas). The core gains a horizontal origin for scissors and viewports and the `_place` / `onInvalidate` hooks. `life/many-editors` (B8) is the browser test `manyEditors`, reported only (headless Chromium, SwiftShader, 180×96 CSS px editors in five columns, 35 on screen):

  | mode | editors | create ms | WebGL contexts | backbuffers MB | all-dirty frame ms (frames) | typing ms/frame |
  |---|---|---|---|---|---|---|
  | private | 4 / 16 / 50 / 200 | 133 / 577 / 3401 / 15227 | 4 / 16 / 16 / 16 | 0.3 / 1.1 / 3.3 / 13.2 | 0.3 / 0.7 / 0.8 / 0.8 (1) | 0.46 / 0.51 / 0.45 / 0.91 |
  | shared copy | 4 / 16 / 50 / 200 | 120 / 198 / 324 / 1223 | 1 | 0.3 / 1.1 / 3.4 / 13.2 | 4.0 (1) / 17.8 (3) / 36.2 (6) / 34.9 (5.6) | 1.50 / 1.93 / 1.60 / 1.69 |
  | shared overlay | 4 / 16 / 50 / 200 | 42 / 84 / 201 / 1094 | 1 | 2.7 | 0.2 / 0.7 / 0.7 / 1.2 (1) | 0.45 / 0.57 / 0.48 / 0.95 |

  Private mode past 16 editors leaves the rest blank (Chromium keeps 16 contexts and loses the oldest), and each context costs about 70 ms to create, which confirms shared mode above about 8 editors. Copy costs about 1 ms per dirty editor here because SwiftShader reads every WebGL frame back to the CPU for `drawImage`; `bitmaprenderer` with `transferToImageBitmap` measured the same (16 editors: 13.5 to 16.0 ms against 16.4 ms), so copy keeps `drawImage`. The device budget spreads an all-dirty redraw over frames of about 6 ms. Hardware GPU numbers are still to be recorded on the benchmark machines.
- **Status (M8, folding): built.** The view maps document lines to visual rows through the new `hiddenLines` facet (sorted, merged line ranges with prefix counts, so `rowOfLine` / `lineAtRow` are binary searches and cost nothing without folds); scrolling, layout, selections, carets, decorations, render layers, gutters, hit testing, `coordsAtPos`, `scrollIntoView` and `visibleLines` use it, and changing the hidden lines keeps the top line in place. `glyphpad/fold` (1.8 KB, in `basicSetup`) has the fold state (`foldEffect` / `unfoldEffect`, mapped through edits, unfolding when a cursor enters hidden lines), the `foldService` facet with indentation folding as the fallback (Lezer foldable ranges plug in through it), `fold.fold` / `unfold` / `toggle` / `foldAll` / `unfoldAll` / `foldLevel2` / `foldLevel3`, `foldGutter()` and a placeholder box after a folded header. Folds hide whole lines, so replace and widget decorations aren't needed for them; those stay with block widgets. Tests: `packages/core/test/fold.test.ts`, browser test `folding` with a golden. Demo bindings follow VS Code (Ctrl+Shift+[ / ], Mod+K Mod+0 / J / L / 2 / 3).
- Exit: the manual screen-reader matrix passes on the bare core and on the demo keymap; axe is clean; the context-loss tests with and without passes are green, including a shared Device with 50 Surfaces. `life/many-editors` (benchmark B8) has recorded private, shared-copy and shared-overlay numbers at 4, 16, 50 and 200 editors, with a single WebGL context in shared mode.

**M9 — Hardening and 1.0**
- Performance tuning (10k cursors, huge files, keys with 2,000 bindings), atlas memory caps, API freeze for `glyphpad` and `@glyphpad/keys`, a docs site with live plugin examples and the demo, framework wrappers, and `createEditor`.
- Exit: 1.0 releases of `glyphpad` and `@glyphpad/keys` with semver commitments; the demo is deployed.

Post-1.0 candidates: opt-in programming ligatures (D3), minimap (as a GPU pass), published keymap presets (VS Code, vim, emacs; D20), Tree-sitter adapter, language-server bridge helpers, WebGPU renderer.

*As built (ahead of plan):* the language-server bridge is `@glyphpad/lsp`, on the public API only. A `LanguageServerClient` speaks JSON-RPC over a pluggable transport (`workerTransport` for servers that run in a Web Worker, `webSocketTransport` for out-of-process servers behind a bridge, `messagePortTransport`); `languageServer({ client, uri, languageId })` syncs the document incrementally from `iterChanges`, draws diagnostics as squiggles in a render layer, shows hover through `glyphpad/tooltip`, and adds `lsp.goToDefinition` plus Cmd/Ctrl+click (other documents go to the host's `openLocation`). The demo runs a TypeScript language server (TypeScript's LanguageService behind `vscode-languageserver`) in a worker for the sample document.

## 21. Key risks

| Risk | Mitigation |
|---|---|
| Canvas text compared unfavorably with native editors | Exact-size bitmap atlas with gamma/contrast tuning; side-by-side spike in M0; pixel-snapped metrics |
| Users expect ligature fonts (Fira Code) to show ligatures | Documented as unsupported in v1; post-1.0 opt-in plan (D3) |
| IME and mobile keyboard quirks | Textarea-diff reconciliation, M0 spike, device matrix |
| Custom scrolling feels non-native | Pixel-exact trackpad deltas, inertia, M0 feel test; tune against VS Code/Monaco |
| Plugin API too shallow or too unstable | Built-ins dogfood the public API; api-extractor review at M6; freeze at M9 |
| A bare core with no bindings feels broken to first-time users | Native-intent baseline keeps typing, arrows and undo working; docs and `createEditor` point to `@glyphpad/keys` plus the demo keymap; the quick-start uses both |
| Native selection reconciliation fights a binding layer | Reconciliation only runs on textarea `selectionchange` that isn't caused by the editor; binding layers call `preventDefault`; `nativeSelectionSync: false` opt-out |
| Layout-independent matching gets edge cases wrong (AltGr, dead keys, IME) | Recorded-layout test matrix; `[Code]` and `dispatch: 'code'` escape hatches; IME events are never matched |
| Pages with many editors hit the browser's WebGL context limit (about 16) and lose the oldest contexts | Device/Surface split from M2; opt-in shared mode uses one context for any number of editors; docs recommend shared mode above about 8 editors; benchmark B8 measures it |
| One context loss in shared mode blanks or stalls every editor at once | Copy presentation keeps last frames visible; input and model keep working; staggered, prioritized restore under the device budget; Canvas2D fallback after repeated losses; `maxSurfacesPerDevice` and Device groups limit the blast radius |
| GL state leaks between editors or from plugin passes on a shared Device | Per-Surface VAOs, full core state re-apply at each Surface boundary, cache invalidation after each pass, dev-only state-leak sampling naming the pass |
| Copy presentation's extra blit and backbuffer per editor erode the shared-mode win | Only dirty editors copy; `bitmaprenderer` path where faster; overlay mode for fixed layouts; B8 benchmark compares all three modes |
| Device-wide atlas sharing makes eviction or rasterization in one editor hurt others | Cross-Surface `lastUsedFrame` eviction, raised page cap in shared mode, focused-first rasterization budget per Device |
| Plugin GPU passes hurt the frame budget or crash the GPU | Per-pass CPU/GPU accounting, quality hint, opt-in auto-disable; error isolation; a pass active at three consecutive context losses is disabled |
| Screen-reader experience on canvas | Proven textarea-context strategy, mirror mode, real-user testing |
| Variant fonts with mismatched widths break the grid | Width check per style; fall back to synthetic bold/italic from the regular face |
| Dev-build checks (Proxies, copies) make dev perf unrepresentative | All performance and allocation gates run on production builds; dev checks can be switched off with `glyphpad.dev.borrowChecks = false` for profiling |
| Plugin authors retain borrowed values and see them change underneath | `@borrowed` TSDoc, readonly types, dev `StaleBorrowError`; docs show copy-out and `out`-parameter patterns |
| Struct-of-arrays makes the plugin API awkward | Numeric builders plus object convenience forms; borrowed accessors; plugin line columns; examples and docs written for both paths |
| Plugins blow the frame budget | Per-plugin timings in `view.stats`; `budgetexceeded` events name the plugin; dev warnings; heavy work steered to the idle clock |
| Coalescing hides intermediate states from plugins that expect one update per transaction | `ViewUpdate.transactions` lists every transaction; `updateListener` and transaction extenders still run per transaction on the event clock |

## 22. Open decisions

- **D1 Text buffer** (*resolved: piece tree*): at 100 MB / 1.67M lines against CM6 `Text`, the piece tree loads in 55 ms vs 164 ms, holds ~1 MB of GC heap vs 72 MB (chunks are slices of the original string; newline indexes are typed arrays), types a keystroke in 0.26 µs vs 1.75 µs, and runs 100k `lineStart` / `lineNumberAt` in 24 / 39 ms vs 74 / 77 ms. Random edits are comparable (3.3 µs vs 2.4 µs).
- **D2 Glyph technique** (*resolved: exact-size bitmap atlas*): in headless Chrome 157 (SwiftShader) at 11–16 px and DPR 1 and 2 with JetBrains Mono, the WebGL2 atlas reproduces Canvas2D per-cell rendering exactly (zero diff). Where the snapped grid coincides with DOM positions (15 px, integer advance), atlas vs DOM differs by a mean of 1.1–2.3 of 255, the same as Canvas2D vs DOM. Edge sharpness is 1.08–1.15× the DOM's (pixel-aligned origins versus fractional positioning), and ink is 95–97% of the DOM's, which the planned contrast adjustment covers. Remaining differences at other sizes come from snapping the cell width (§5.1), not glyph quality. To be confirmed by eye on the reference Mac (ANGLE/Metal) at M2.
- **D3 Shaping and ligatures** (*revised*): no shaping on the grid. The open question is opt-in programming ligatures. They could be built by rasterizing configured sequences (`=>`, `!==`) as multi-cell sprites through canvas, which shapes them, and splitting the sprite when a cursor sits inside it. *Recommend no ligatures in v1, opt-in after 1.0.*
- **D4 Font sourcing** (*revised, effectively resolved*): any CSS font stack (web font via `FontFace` or system font) that passes the monospace check; fallback glyphs come from the CSS stack and are fitted to 1 or 2 cells. *Recommend as stated.*
- **D5 Default highlighter**: Lezer or TextMate. *Recommend Lezer by default, with the TextMate adapter.*
- **D6 API style**: CodeMirror-6-style immutable state plus extensions, or a simpler imperative API. With deep plugin support now a requirement, the CM6 style carries more weight. *Recommend the CM6-style core plus `createEditor`.*
- **D7 Rich text** (*resolved*): plain text only. Styling comes only from highlighters and decorations, and there are no document marks or serialized styles.
- **D8 Canvas2D fallback in v1**: *Recommend shipping it*; it is cheap on the grid because it draws from the same atlas.
- **D9 Font styles** (*new*): one family with four styles (regular/bold/italic/bold-italic), or regular only, or multiple families. *Recommend one family with four styles*: themes depend on bold and italic, the cost is a few atlas slots, and missing variants are synthesized.
- **D10 Scrolling** (*resolved: custom*): Chrome caps scroll height at 33,554,428 px (1,677,721 lines at 20 px; 10M lines silently truncated), Firefox at about 0.9M lines, and native has no overview ruler. Custom scroll math in float64 is exact. Trackpad feel can't be judged headless and is a manual check in the M2 demo.
- **D11 Box selection past line end** (*new*): virtual space (cursors past the end of a line, as in JetBrains editors) or clamping to the line end (VS Code). *Recommend clamping in v1.*
- **D12 Multi-cursor mouse modifier default** (*new*): Alt or Mod. *Recommend Alt (VS Code default), configurable.*
- **D13 Packaging** (*revised*): built-in editor features ship as subpath exports of `glyphpad`, not separate packages. The keybinding library and demo app are separate workspace packages (§18). *Recommend as stated*: one version for the core and its built-ins, an independent version for `@glyphpad/keys`.
- **D14 License and names**: MIT or Apache-2.0; final names for the core and for the keybinding library. The keybinding library is useful well beyond the editor and might deserve its own unscoped name.
- **D15 Render thread** (*new*): main-thread rendering, or an `OffscreenCanvas` render worker fed by `SharedArrayBuffer`. A worker would isolate rendering from host-app jank, but it requires cross-origin isolation (COOP/COEP) for SharedArrayBuffer and adds about one frame of input latency. *Recommend main thread in v1*, keeping every hot structure in ArrayBuffers so the move stays possible.
- **D16 Frame budget target** (*resolved: 4 ms steady state / 8 ms worst case*): the CPU skeleton frame loop (stages 0–6, a 1M-line document with 2.5M token ranges, 60 rows plus overscan, row-slot instance streams; Node 22) measured frame p50 / p95 of 0.8 / 1.0 µs for redraw-only, 4 / 6 µs for smooth scroll, 97 / 107 µs for a full-viewport page jump (80 rows laid out), and 14 / 83 µs while typing; idle schedules no frame. Steady-state frames allocate nothing (≤ 14 B/frame of measurement noise over 600 frames, with no GC); typing allocates about 3.5 KB per keystroke in the transaction (of which the piece-tree path copy is about 200 B), plus up to ~11 KB in `RangeSet.map` when a 1M-line document carries 2.5M token ranges. That case exceeds the 10 KB keystroke target (§3.4), so it goes on the M9 tuning list (a third tree level or smaller chunks). This leaves well over 3 ms of the budget for rasterization, GPU submission, DOM writes and plugins, and supports the 6 ms device budget for shared mode (§7.6). Browser numbers under 4× CPU throttling come with the M2 benchmark harness.
- **D17 Core input baseline without a binding layer** (*new*): keep the native-intent baseline (typing, Enter, Backspace, platform undo, native arrow reconciliation), or make the bare core accept insert-only text input. *Recommend keeping the baseline*: it costs little, keeps a bare editor accessible, and doesn't count as a keymap because the platform decides which keys produce the intents. Hosts can switch it off.
- **D18 Default key dispatch** (*new*): logical keys with a US-`code` fallback for non-Latin layouts, or physical `code` everywhere. *Recommend logical with fallback*, with `[Code]` per binding and a global `dispatch: 'code'` switch.
- **D19 Where the editor adapter lives** (*new*): a subpath of `@glyphpad/keys` with a type-only peer dependency, a subpath of the core, or its own package. *Recommend a subpath of `@glyphpad/keys`*, so the core stays keymap-free and the adapter can't drift from the matcher.
- **D20 Publishing the VS Code keymap** (*new*): keep it inside the private demo for v1, or publish `@glyphpad/keymap-vscode` now. *Recommend keeping it in the demo until the command catalog freezes at M9*, then publishing it as a preset. Users can copy it before then.
- **D21 GPU pass API exposure** (*new*): `fullscreenPass` helper only, or also raw `ctx.gl` with a state-restoration contract. *Recommend both*, with raw access marked experimental until 1.0. Motion blur and most effects need only the helper.
- **D22 Post-processing scope default** (*new*): post passes process only the content layer (text plus gutter), with scrollbars and the overview ruler drawn afterwards, or the whole canvas. *Recommend content only*, with `includeChrome: true` as an opt-in.
- **D23 Dev-build mutation and retention detection** (*new*): a read-only Proxy with generation checks for objects plus copy-and-compare for typed arrays, versus handing out frozen copies (which allocate and hide reuse bugs), versus types only. *Recommend Proxy plus copy-compare, dev only*, compiled out of production (MEM-6).
- **D24 Allocating convenience APIs** (*new*): keep `lineAt`, `selectionToJSON`, object `Decoration.*` and the `tokens()` iterator as documented cold-path conveniences flagged by lint in hot code, or remove them. *Recommend keeping them*: they help onboarding, and lint keeps them off hot paths.
- **D25 GPU Device versus Surface; shared WebGL context for many editors** (*resolved; benchmark plan B8, decided by the user*): separate `GpuDevice` (context, programs, atlases, pools, render targets) from each editor's `Surface` (canvas, viewport, per-editor state) from M2. v1 defaults to one private Device per editor. Shared mode is opt-in: one Device, one page-level scheduler, and copy presentation by default, with overlay presentation for fixed-layout apps. Design in §7.6.
