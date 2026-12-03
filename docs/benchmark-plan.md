# glyphpad — Benchmark and Stress-Test Plan

Companion to the architecture plan, [`plan.md`](./plan.md). It covers all three packages: `glyphpad` (core), `@glyphpad/keys` and `apps/demo`. Section references such as §3.1 or MEM-2 point into the architecture plan.

*Revision 2 (Dec 2, 2026):* benchmarks are **manual and local-first, on one reference machine: the user's Mac laptop**. Nothing in this plan runs automatically in CI. Deterministic checks such as the zero-allocation and GL-call tests stay in CI as ordinary tests (§7). CI benchmark tiers, GPU runners, lab hardware, PR comments and the hosted dashboard are gone.

**Goal**: pick a scenario, run it, profile it, change code, and see a trustworthy before/after delta in minutes, with results that stay comparable across weeks of work on the same laptop.

## 1. Principles

1. **One reference machine.** All timing numbers come from the user's Mac. Every run records a machine fingerprint (§6.1), and the tools refuse to compare runs with different fingerprints unless forced.
2. **Budgets come from the architecture, in one place.** Every number in §1 and §3 (4 ms editor CPU per frame, 8 ms worst case, 2 ms GPU, keystroke-to-paint p95 < 8 ms, zero allocations per steady-state frame, < 10 KB per keystroke, < 2 µs per keydown) lives in `bench/budgets.ts`. Scenarios, reports, the HUD and the CI tests all read that file. Timed runs use **4× CPU throttling by default** as a stand-in for the "mid-range laptop" in §1, and the main-thread budgets are judged at that rate (§4.8, B9).
3. **Benchmarks and tests are different things.** A **test** asserts something deterministic (allocations = 0, draw calls = N, no leaked handles) and runs in CI. A **benchmark** measures time, needs a quiet real machine, and is run by hand. They share fixtures, input traces and bench hooks, but never thresholds or baselines.
4. **Production builds only** (MEM-6, §21 risk table). A `__BENCH__` build is the production build plus the hooks in §4.6.
5. **Measure and profile in separate runs.** Tracing, user-timing marks and heap sampling allocate and slow the page. Profiling runs are labelled and never compared with a baseline.
6. **A/B on the same machine, interleaved, in one session.** A regression is judged by running both builds back to back in alternation, not by comparing with a number from last week. Stored baselines (§6.2) are for trend-watching and quick checks; the decisive comparison is a fresh A/B.
7. **Every result is reproducible from its record**: commit, build hash, scenario id, seed, fixture hash, input trace, browser build, flags and machine fingerprint are stored with the numbers.

## 2. Scenario catalog

Each scenario has a stable id (`group/name`), a seeded fixture, a deterministic input script and metrics with budgets. **Set** says which named set includes it: **smoke** (about 13 scenarios, ~15 min, the default before and after a change), **full** (the whole catalog, ~2 h, at milestone exits), **soak** (long runs, started on purpose). Every scenario is also in its group set (`doc`, `scroll`, `type`, …). **†** marks scenarios whose deterministic counters also exist as a CI test (§7).

Fixtures are generated from a seed (§4.4) unless noted. "Code" means synthetic code-like text with a realistic mix of line lengths, indentation, tabs, strings and comments for JS, Python and JSON.

### 2.1 Documents and layout

| Id | Setup | Script | Primary metrics and budget | Set | MS |
|---|---|---|---|---|---|
| `doc/open-1m` | 1M lines of code, ~100 MB | Load, first paint, scroll to end | Load-to-first-paint, heap after load, line-table bytes (≈ 12 B/line, §3.2), long tasks | full | M2 |
| `doc/open-10m` | 10M short lines | Load, jump to middle, type 50 chars | Line-table memory, row↔line lookup µs, keystroke CPU | full | M2 |
| `doc/minified-line` † | One 5 MB line (minified JS) | Load, scroll horizontally end to end, type at col 2.5M | Frame CPU unchanged vs a short line (§5.3), instances per frame ≈ visible cells | smoke | M2 |
| `doc/wide-unicode` | 200k lines mixing CJK, emoji ZWJ sequences, combining marks, tabs, control chars | Scroll, cursor sweep | Off-fast-path layout µs/row, column-map arena bytes, atlas rasterizations per frame (≤ cap) | full | M2 |
| `doc/soft-wrap` | 1M lines, wrap on, 30% long lines | Resize the viewport width every frame for 2 s, then scroll | Height-estimate correction cost, scroll-anchor drift (must be 0 px), frame CPU | full | M8 |
| `doc/fold-storm` | 200k lines of nested code | `foldAll`, `unfoldAll`, `foldLevel(2)` × 20 | Fold-map update µs, worst-case frame CPU | full | M8 |

### 2.2 Scrolling

| Id | Setup | Script | Primary metrics and budget | Set | MS |
|---|---|---|---|---|---|
| `scroll/wheel-steady` † | `doc/open-1m` fixture, highlighted | 600 frames of steady wheel deltas | Frame CPU p50/p95/p99 ≤ 4 ms, **0 allocations**, 0 GC, upload bytes = uniforms only (§3.4) | smoke | M2 |
| `scroll/fling` | Same | Trackpad fling recorded on the reference Mac (inertial decay over ~1.5 s) | Frame interval p99, dropped frames, rows exposed per frame vs layout µs, GPU ms | smoke | M2 |
| `scroll/thumb-jump` | Same | Drag scrollbar thumb top↔bottom 10× in 2 s | Worst frame CPU ≤ 8 ms, rows laid out per frame, atlas misses | full | M2 |
| `scroll/page-repeat` | Same | PageDown held at key-repeat rate (33 Hz) for 5 s | Input-to-paint p95, coalesced transactions per frame | full | M3 |
| `scroll/idle` † | Any document, focused, blink on | No input for 10 s | Frames scheduled = 1 per blink, CPU ≈ 0, no holds active (§3.1) | full | M2 |

### 2.3 Typing, editing and paste

| Id | Setup | Script | Primary metrics and budget | Set | MS |
|---|---|---|---|---|---|
| `type/human` † | 10 MB JS, highlighted, mid-file | 2,000 keystrokes at recorded human cadence (~8–12 cps with bursts) | **Input-to-paint p95 < 8 ms**, transaction < 0.5 ms, bytes/keystroke < 10 KB | smoke | M3/M7 |
| `type/repeat-storm` | Same | Backspace and `a` auto-repeat at 33 Hz and 60 Hz, plus a 1 kHz event injector | Transactions coalesced per frame, frame CPU, no frame rendered inside a handler | full | M3 |
| `type/paste-large` | Empty and 1M-line docs | Paste 1 MB, 10 MB, and 100k short lines; then undo/redo | Paste transaction ms, first paint after paste, history entry bytes, major GC count | smoke | M3 |
| `type/multi-cursor` † | 50k-line doc with 1k, 10k and 50k cursors | Type 200 chars, Backspace 50, undo | Transaction µs (10k cursors "well under 1 ms" for mapping, §3.2), selection-stream upload bytes, frame CPU | smoke | M5 |
| `type/ime` | 10k-line doc, Chromium only | CDP `Input.imeSetComposition` sequences (Japanese, 50 compositions) | Composition input-to-paint, 1 transaction per commit, no textarea desync | full | M3 |
| `type/undo-deep` | 10 MB doc after 5,000 mixed edits | Undo 5,000 then redo 5,000 | µs per undo, history memory, heap after GC | full | M3 |

### 2.4 Selection and mouse

| Id | Setup | Script | Primary metrics and budget | Set | MS |
|---|---|---|---|---|---|
| `sel/drag-autoscroll` † | 1M-line doc | Pointer down, 1 kHz pointermove drag out of the viewport for 5 s (autoscroll), release | ≤ 1 selection transaction per frame (§3.1), frame CPU, selection upload bytes | smoke | M5 |
| `sel/box` | 100k lines with tabs and CJK | Shift-Alt-drag box over 10k rows | Ranges produced, box-update µs per frame, merged-rect instance count | full | M5 |
| `sel/all-occurrences` | 10 MB JS | `selectAllOccurrences` on a common identifier (~50k cursors), then type | Command ms, SelectionSet sort/merge µs, frame CPU | full | M5 |
| `sel/click-matrix` | 10k lines | 500 random clicks, double/triple clicks, Alt-clicks | Input-to-paint p95, hit-test µs (O(1) fast path, §9.1) | full | M5 |

### 2.5 Highlighting, decorations and plugins

| Id | Setup | Script | Primary metrics and budget | Set | MS |
|---|---|---|---|---|---|
| `hl/storm` | 10 MB JS, fully parsed | Insert `/*` at line 1 (invalidates everything), wait 2 s, delete it; repeat 10× | Idle slice ≤ 4 ms, `fg`-only upload (~240 KB full screen, §3.4), keystroke p95 during reparse, time until fully re-highlighted | smoke | M7 |
| `hl/theme-switch` | 10 MB JS | Switch among 4 themes, 20× | Style-table rebuild µs, full re-upload bytes with orphaning, worst-case frame CPU | full | M7 |
| `hl/textmate-worker` | 2 MB TypeScript, TextMate adapter | Type at top of file for 10 s | Worker round trip, main-thread cost per token batch, colour flashes (should be 0) | full | M7 |
| `deco/marks-100k` | 1M lines, 100k lint marks and 10k squiggles | Scroll, type at random positions | RangeSet map µs per edit, stage 4 build µs, decoration-pass draw calls | full | M6 |
| `deco/widgets` | 50k lines, 5k inlay-hint widgets (GL cells) + 200 DOM widgets | Scroll | DOM pool reuse (no new nodes after warm-up), stage 8 µs | full | M6 |
| `deco/search-all` | 100 MB doc | Search a token with ~1M hits, highlight all, overview ruler | Idle-time search slices, ruler build µs, frame CPU while searching | full | M6 |
| `plug/many-noop` † | 10k lines, 0 / 10 / 50 / 200 no-op ViewPlugins | `scroll/wheel-steady` + `type/human` scripts | Per-plugin overhead µs/frame (slope); allocations stay 0 | full | M6 |
| `plug/slow` † | One plugin burning 6 ms in `update` | Type | `budgetexceeded` names the plugin; overrun spills off-screen work first | full | M6 |
| `plug/line-columns` | 1M lines, 10 plugin `lineData` columns | Insert/delete 1k-line blocks at random | Column shift µs | full | M6 |
| `plug/reconfigure` † | 10k lines | Compartment reconfigure (language, theme, 5 plugins) × 100 | Reconfigure ms; pool handles after destroy = 0 | full | M6 |

### 2.6 GPU and atlas

| Id | Setup | Script | Primary metrics and budget | Set | MS |
|---|---|---|---|---|---|
| `gpu/no-pass` † | Any | `scroll/fling` | Draw calls (a "few", §7.1), **no offscreen target**, GPU ms ≤ 2 | smoke | M2 |
| `gpu/motion-blur` | Built-in display and a 4K external display if attached | `scroll/fling` with motion blur | Pass GPU ms (0.3–0.8 ms target, §7.5.7), pass CPU ≤ 20 µs, crisp final frame, target released after 2 s | smoke | M6 |
| `gpu/pass-chain` | 3 post passes + 2 scene passes | Fling + type | Ping-pong target count, per-pass budget accounting, `quality` drop behaviour | full | M6 |
| `gpu/atlas-thrash` | 20k unique graphemes (CJK, emoji) across 4 styles | Scroll through the whole file | Rasterizations/frame (≤ cap), spill to next frame, LRU evictions, page count ≤ 4 | full | M2/M7 |
| `gpu/zoom-storm` | 10 MB JS | Ctrl-wheel zoom 8→32 px and back over 3 s | Atlas rebuild cost, full re-upload bytes, worst frame | full | M8 |
| `gpu/context-loss` † | With and without passes | `WEBGL_lose_context` lose/restore × 10 | Restore-to-first-frame ms; no leaked GL objects | full | M8 |
| `gpu/canvas2d` | Canvas2D fallback | `scroll/wheel-steady`, `type/human` | Same metrics, separate budget | full | M8 |

### 2.7 Keybindings (`@glyphpad/keys`)

| Id | Setup | Script | Primary metrics and budget | Set | MS |
|---|---|---|---|---|---|
| `keys/dispatch-2000` † | 2,000 bindings, 3 layers, 200 when-clauses | 10k synthetic keydowns, 50% matching | **< 2 µs per keydown**, **0 allocations** on match and non-match paths (§11.5) | smoke | M4 |
| `keys/chords` † | VS Code keymap (~180 bindings) + 500 chords | Chord prefixes, ambiguous `g g` sequences | Pending-state µs, 0 allocations | full | M4 |
| `keys/when-heavy` | 500 bindings on one keystroke with deep when-clauses | 10k keydowns | VM µs per candidate | full | M4 |
| `keys/recompile` | 2,000 bindings | `keymap.add` / `remove` / `setLayer` × 1,000 | Incremental recompile µs (cold path; tracked, loosely budgeted) | full | M4 |
| `keys/e2e` † | Demo app, VS Code keymap | Key through adapter → `view.exec` → paint (`mod+d` × 500, arrows) | Input-to-paint p95; 0 allocations outside the transaction (§3.5) | smoke | M4 |

### 2.8 Lifecycle and soak

| Id | Setup | Script | Primary metrics and budget | Set | MS |
|---|---|---|---|---|---|
| `life/startup` | Demo and a minimal page with `createEditor` | Cold and warm load, 10 KB and 10 MB docs | Script eval ms, time to first editor paint, ASCII warm-up < 5 ms (§6.2), JS heap | smoke | M2 |
| `life/teardown-cycle` † | 10k-line doc with `basicSetup`, passes, keys adapter | Create → type → scroll → `destroy()` × 200 | Retained-heap slope ≈ 0, detached DOM = 0, GL objects = 0, pool handles = 0 (memlab, §5.4) | full | M6 |
| `life/many-editors` | 50 small editors on one page | Scroll the page, focus each, type | Per-editor memory, frames only for dirty editors, WebGL contexts used; run in per-editor and shared-context modes (B8) | full | M8 |
| `soak/mixed-30m` | 10 MB JS, `basicSetup`, Lezer, demo keymap | 30 min replay of a recorded real session (typing, scrolling, search, undo, multi-cursor) | Heap slope (MB/h), GC pause p99, pool high-water stability, frame-CPU drift from minute 1 to 30, thermal state over time | soak | M7 |
| `soak/typing-5m` | 10 MB JS | 5 min scripted typing | No major GC (§3.4), bytes/keystroke | soak | M3 |

### 2.9 Microbenchmarks

Run locally with tinybench (§4.7). They isolate one function so a change can be iterated on in seconds.

| Area | Benchmarks |
|---|---|
| Text buffer | piece tree vs rope (D1): insert/delete at random offsets, `lineNumberAt`, `lineStart`, `sliceString`, load 100 MB |
| Changes | `ChangeSet.compose`/`map`/`invert` with 1 and 10k ranges |
| Containers | chunked line table insert/delete at 10M lines; `RangeSet` map and cursor iteration; `SelectionSet` map/sort/merge at 10k and 100k |
| Layout | fast-path row layout, wide-char row layout, column-map build, hit test |
| Build | per-cell style merge, instance stream write for a 300-column row |
| Keys | keystroke encode, hash probe, when-clause VM, parse/compile 2,000 bindings |
| Highlight | Lezer incremental reparse after a 1-char edit, `TokenSink` throughput |

## 3. Metrics

| Metric | Definition | Source | Notes |
|---|---|---|---|
| **Editor CPU per frame** | Sum of stages 0–8 for one frame | `view.stats` ring buffer (§3.1) | p50/p95/p99/max over the measured window; the main budget metric |
| **CPU per stage** | Per-stage time, plus per-plugin and per-pass time (§7.5.6) | `view.stats` | Stacked bars in reports; shows which stage moved |
| **Frame interval** | rAF timestamp delta, and presented-frame delta from the trace | rAF + Chrome trace frame events | Pacing; dropped frames = intervals > 1.5 × refresh interval. Headed, vsync on |
| **Input-to-paint latency** | From `event.timeStamp` to the frame that shows the result | (1) Chrome trace `EventLatency` (to presentation), (2) Event Timing API, (3) editor-side: event timestamp → end of stage 7 of the frame whose drained dirty set contains that transaction | (1) is authoritative; (3) also works for in-page injection |
| **GPU time** | Per frame, per core pass group and per plugin pass | `EXT_disjoint_timer_query_webgl2` (async, a few frames late) | Reported as unknown when the extension isn't exposed (§7.5.6); then GPU-process slices from the trace are the fallback |
| **Allocations** | Bytes allocated per frame, per keystroke, per command | CDP `HeapProfiler.startSampling` with a small interval (allocation runs only); young-gen GC count from trace `v8.gc` | Lockstep mode gives exact frame counts |
| **GC** | Count and pause time of minor and major GCs | Trace `v8.gc` | Soak and typing scenarios |
| **Heap** | JS heap after a forced GC; ArrayBuffer/external bytes; GPU memory | `Runtime.getHeapUsage`, `HeapProfiler.collectGarbage`, `performance.measureUserAgentSpecificMemory` (bench page is cross-origin isolated), `view.stats.gpuMemory`, `view.stats.pools` | Slope matters more than level |
| **Upload bytes** | Bytes per frame by stream (`cell`, `glyph`, `fg`, selection, row-offset texture, atlas texels, uniforms) | Editor counters (§4.6), cross-checked by the GL spy | Deterministic; checked against §3.4 per change kind |
| **Draw calls and state** | Draw calls, program switches, framebuffer binds, offscreen targets alive | Editor counters + GL spy | The zero-overhead pass rule (§7.5.1) is a counter check |
| **Work counters** | Dirty rows, rows laid out, instances written, glyphs rasterized, transactions coalesced, idle slices and max slice, frames scheduled | Editor counters | Explain timing changes; deterministic |
| **Startup** | Script evaluation, editor construction, first paint, ASCII warm-up | `performance.now()` deltas; trace in profiling runs | Cold vs warm cache |
| **Long tasks** | Main-thread tasks > 50 ms | `PerformanceObserver('longtask')` and trace | Also used for competitor runs |
| **Run health** | Thermal state, power source, calibration score, background CPU | Preflight and post-run checks (§7.2) | Stored with every run; a run with bad health is flagged |

**Percentiles**: computed over all measured frames or events of one run after warm-up. A run's summary is p50/p95/p99/max plus counts. Across runs, comparisons use the **median of run-level p95** (and p50) with a bootstrap confidence interval (§6.3). Max is reported, never used as a verdict.

## 4. Harness design

### 4.1 Layout
```
packages/bench/                 private workspace package
  budgets.ts                    single source of budgets (§1)
  scenarios/<group>/<name>.ts   defineScenario(...)
  sets.ts                       smoke, full, soak, group sets
  fixtures/                     seeded generators + pinned real corpora (by hash)
  traces/                       recorded input traces (.gpt, §4.3)
  runner/page/                  Vite entry: bench.html, loads __BENCH__ builds
  runner/node/                  `pnpm bench` CLI (Playwright + CDP)
  adapters/                     glyphpad, codemirror6, monaco (§8)
  micro/                        *.bench.ts (tinybench via vitest bench)
  report/                       comparison, HTML report, history charts
```

```ts
export default defineScenario({
  id: 'scroll/wheel-steady',
  sets: ['smoke'],
  fixture: { kind: 'code', lang: 'js', lines: 1_000_000, seed: 42 },
  setup: async (ed) => { await ed.highlightAll(); ed.scrollTo({ top: 0 }); },
  input: { trace: 'wheel-600f.gpt' },          // or generate(seed) => events
  warmup: { frames: 120 },
  measure: ['frameCpu', 'stages', 'alloc', 'upload', 'drawCalls'],
  expect: { 'counters.allocBytes': 0, 'counters.upload.fg': 0 }, // also exported to the CI test (§7)
});
```

### 4.2 In-browser runner
- `bench.html` loads the `__BENCH__` builds of `glyphpad` and `@glyphpad/keys` and a pinned local web font (JetBrains Mono woff2, no network). It exposes `window.__bench` with `load(scenario)`, `run()` and `results()`.
- Fixed window (1600×1000 CSS px) and theme; DPR 2 on the built-in Retina display, plus an optional DPR 1 configuration on an external display. The page is served cross-origin isolated (COOP/COEP) so `measureUserAgentSpecificMemory` works.
- The same runner powers the demo: `apps/demo/?bench=<scenario-id>` runs a scenario in a normal browser window with the HUD visible, for interactive investigation.
- The page does no network I/O during a measured window.

### 4.3 Deterministic input replay
**Trace format** (`.gpt`, glyphpad trace): compact gzip NDJSON of `{t, type, ...fields}` covering keydown/keyup, beforeinput, composition, pointer, wheel and paste, with times relative to the start. Traces come from generators (`generate(seed)`), recordings in the demo (`?record` captures a real session on the Mac; used for `scroll/fling` and the soak), and hand-written scripts.

**Two drivers**, chosen per scenario:

| Driver | How | Good for | Not good for |
|---|---|---|---|
| **In-page injection** | A bench hook feeds events straight into the editor's input controller and the keys adapter | Exact reproducibility; counters | True input-to-paint latency |
| **CDP input** | Playwright/CDP `Input.dispatchKeyEvent`, `dispatchMouseEvent`, `imeSetComposition` at trace times | Real event pipeline, `EventLatency`, IME | Bit-exact timing (about ±1 ms jitter) |

**Two clocks**:
- **Lockstep mode**: the frame scheduler is driven by a test clock (`__bench.clock.step(16.667)`), and trace events are delivered between steps by trace time. Frame boundaries are identical on every run, so counters are exact. The CI tests (§7) use this mode.
- **Realtime mode**: real rAF and wall-clock delivery. Every timing metric uses it.

Both modes end with a correctness check: a hash of the document text and selection must match the value recorded with the trace, so a "faster" build that drops input fails.

### 4.4 Fixtures
- Seeded generators (a small PRNG such as mulberry32) for code-like text per language, long lines, Unicode mixes and decoration sets. Generated once per (generator version, seed) and cached by content hash in the results directory (§6.2).
- Pinned real corpora by SHA-256: a large real TypeScript source, minified bundles, a 100 MB log, a large JSON. Fetched once, verified by hash, kept outside the git tree.

### 4.5 Browser setup on the Mac
- **Default: headed Chromium** (the Playwright-pinned build) through ANGLE on Metal, in a real window on the built-in display, vsync on. This is the only configuration whose numbers count, because it presents real frames at the display's refresh rate.
- **Refresh rate: 60 Hz** (B9). The reference Mac's built-in display is a 120 Hz ProMotion panel (§6.1). In its default "ProMotion" mode it varies between 24 and 120 Hz, and Chromium then delivers rAF at up to 120 Hz, which would halve the frame interval and make pacing numbers incomparable. Before a benchmark session:
  1. Open **System Settings → Displays**, select the built-in display, and set **Refresh Rate** to **60 Hertz** (not "ProMotion", and not 59.94, 50 or 48 Hz).
  2. Leave the resolution on the everyday scaled setting (2056 × 1329 "looks like" on the reference machine), so the window size and DPR match the fingerprint.
  3. Run `pnpm bench doctor`. It verifies the mode in two ways (§7.2) and refuses to start if either check fails.
  4. Switch back to ProMotion after the session if you like; nothing in the harness changes the setting itself.

  Pacing metrics use 16.7 ms as the frame interval. Plugging in or unplugging an external display can reset the built-in display's mode, so `doctor` re-checks before every command, not once per day.
- **Throughput mode**: some scenarios also run with `--disable-gpu-vsync --disable-frame-rate-limit` to see uncapped frame cost, where Chromium honours those flags on macOS. These numbers are kept apart from vsync-on results.
- **Headless** runs are allowed for quick micro-level checks and allocation runs, but their timings are labelled and not compared with headed baselines.
- Every run reads `WEBGL_debug_renderer_info` and fails if the renderer isn't the Apple GPU through Metal (for example if it fell back to SwiftShader), so GPU numbers from the wrong renderer never get stored.
- **CPU throttling**: on by default at 4× for every timed run; see §4.8.

### 4.6 Bench hooks the core must provide
These are architecture requirements created by this plan. They ship only in `__BENCH__` and test builds, except the counters (B1).
- **Test clock**: replaces rAF and the idle scheduler with a steppable clock (§7.5.7 already assumes one for golden tests).
- **Input injection**: feeds trace events into `InputController`, `MouseController` and the keys adapter.
- **Counters**: a fixed `Float64Array` of per-frame counters next to the stage timings in `view.stats`: upload bytes per stream, draw calls, program switches, targets alive, dirty rows, rows laid out, instances, glyphs rasterized, transactions coalesced, idle slices and max slice. Incrementing preallocated slots keeps MEM-2.
- **GL spy**: an optional wrapper around the WebGL2 context that counts calls and bytes and tracks live GL objects. Used by the CI tests and leak checks; never active during timing runs.
- **Bench marks**: `performance.mark/measure` per stage, only in profiling runs (they allocate).

A bundle test confirms the production build contains none of the hook code, and a paired local run confirms `__BENCH__` frame CPU equals production within noise.

### 4.7 Microbenchmarks
- **tinybench through `vitest bench`** for the committed micro suite. It is already in the Vitest toolchain, runs in Node and in Vitest browser mode (Chromium), and writes JSON that the comparison tool reads. Node runs cover model and keys code; TypedArray-heavy hot loops are also run in Chromium, because Node's V8 can lag Chrome's. Run with `pnpm bench micro`, never in CI.
- **mitata** for ad-hoc deep dives: lower overhead at nanosecond scale, GC and heap stats with `--expose-gc` (decision B3).

### 4.8 CPU throttling (default 4×)
**Default.** Every timed browser run (`run`, `ab`, `compare`, `baseline save`, `watch`, `bisect`, `compete`, and profiling runs, so profiles match the numbers they explain) is throttled 4×. After the page is created and before the fixture loads, the runner opens a CDP session and calls `Emulation.setCPUThrottlingRate({ rate: 4 })`, then checks it took effect with the calibration probe below. The rate stays fixed for the whole run, including warm-up.

**Flag.** `--cpu-throttle <n>` sets the rate, for example `--cpu-throttle 2`. `--cpu-throttle 1` turns throttling off and skips the CDP call. `ab` applies the same rate to both sides. The Node microbenchmarks (§4.7) can't be throttled through CDP; they always run at rate 1, and their records say so.

**Recorded and matched.** The rate is stored in every run record and is part of the fingerprint hash (§6.1). Baselines, A/B comparisons, `history` and `bisect` therefore only ever compare runs at the same rate. A 4× baseline and a 1× run are different series, and `--force` does not merge them.

**How budgets apply.**
| Budget kind | Under the default 4× | At any other rate |
|---|---|---|
| Main-thread time: editor CPU per frame (≤ 4 ms steady, ≤ 8 ms worst), per-stage budgets (§3.1), transaction < 0.5 ms, idle slice ≤ 4 ms, plugin and pass CPU, < 2 µs per keydown | Judged **as written**, against the measured throttled time. Nothing is divided by 4 | Reported against the budget but marked **informational**; budgets are defined at 4× |
| Input-to-paint p95 < 8 ms | Judged as written at 4×. Part of this path (compositor, GPU process, presentation) isn't throttled, so it is a mixed measure (caveats below) | Informational |
| GPU time (≤ 2 ms per frame, plugin-pass allowance) | Judged as written. The GPU process isn't throttled, so the number is close to an unthrottled run | Judged as written |
| Frame pacing at 60 Hz (dropped frames) | Judged, because main-thread overruns at 4× are exactly what drops frames on slower hardware | Informational |
| Counters: allocations, uploads, draw calls, dirty rows, transactions per frame | Rate-independent; same `expect` values at any rate | Same |
| Startup and load times, heap, GC counts | Tracked for trends only; no budget | Same |

**Caveats** (repeated in every report header for throttled runs):
- **Main thread only.** Throttling slows the page's main renderer thread. Workers (the TextMate tokenizer worker, §16), the compositor and raster threads, V8's concurrent and parallel GC helper threads, and the GPU process run at full speed. Work that moves off the main thread looks relatively cheaper than it would on a slower machine.
- **No GPU effects.** GPU time, upload cost, shader cost and presentation aren't scaled. GPU budgets still describe the Mac's GPU, not a mid-range one.
- **No memory or cache effects.** A slow machine also has smaller caches, lower memory bandwidth and slower storage. Throttling stretches time uniformly, so cache-sensitive code (large TypedArray scans, the 10M-line table) looks better than it would on real slow hardware. Throttling is a proxy for slower hardware, not a model of it.
- **More noise.** Chromium throttles by pausing the main thread in time slices, which adds jitter to short measurements, distorts sub-millisecond timings, and amplifies background interference by the same factor. Throttled runs therefore use more runs and a wider noise tolerance (§6.3, §7.2).
- **Latency mixes throttled and unthrottled parts.** Main-thread handling and the frame pipeline are throttled; event routing in the browser process, compositing and display aren't.

## 5. Profiling integration

`--profile` repeats the measured window with instruments attached and saves artifacts next to the run record. Profiling numbers are labelled and excluded from comparisons.

### 5.1 Chrome trace
- CDP `Tracing.start` with categories `devtools.timeline`, `disabled-by-default-devtools.timeline.frame`, `blink.user_timing`, `v8.gc`, `v8.execute`, `latencyInfo`, `input`, `gpu`, `disabled-by-default-gpu.service`, `disabled-by-default-v8.cpu_profiler`.
- Saved as `trace.json.gz`; `pnpm bench open-trace <run>` opens it in Perfetto UI. Stage marks (§4.6) show each frame's stages aligned with GPU-process work and GC.
- **Metric extraction** uses Perfetto trace processor (SQL over the trace): `EventLatency` percentiles, GC pause totals, long tasks, presented-frame intervals. Competitor runs (§8) rely on this, because they have no `view.stats`.

### 5.2 CPU profiles
- CDP `Profiler.start` with a 100 µs sampling interval; saved as `.cpuprofile`, with a speedscope link in the HTML report.
- `pnpm bench diff-profile <runA> <runB>` compares self time per function, usually the fastest way to see what a change did.

### 5.3 Allocation profiles
- CDP sampling heap profiler over the window, listing allocation sites by stack. When an `expect` on allocations fails, the top sites are printed.

### 5.4 Heap snapshots and leak detection
- `--heap-snapshot=before,after` around a scenario. Teardown and reconfigure scenarios use **memlab** (snapshot diff, detached DOM, retainer paths) to show what still holds editor objects after `destroy()`.
- With pool statistics (`view.stats.pools`, MEM-8) and the GL spy's live-object count, this covers JS, DOM, pool and GPU leaks.

### 5.5 Editor stats
- Every run record embeds the `view.stats` ring buffer and counters for the measured window, so a comparison already shows which stage and which counter moved.
- The demo HUD shows the same data live; `?bench=` runs add a "save baseline / compare to baseline" panel.

## 6. Results: storage, baselines and comparison

### 6.1 Run record and machine fingerprint
One JSON document per (scenario, configuration, run):
- **Identity**: commit, dirty-tree flag and diff hash, build hash, scenario id and version, fixture hash, trace hash, seed, set name, free-text note (`--note "try pooled rects"`).
- **Machine fingerprint**: model identifier (`sysctl hw.model`), chip (`machdep.cpu.brand_string`), performance/efficiency core counts, RAM, macOS version and build (`sw_vers`), Chromium build, ANGLE/GPU renderer string, Node and pnpm versions, display (built-in or external, resolution, scale, fixed refresh rate), and the **CPU throttle rate** (§4.8). The fingerprint is hashed; comparisons across different hashes are refused without `--force`, except a throttle-rate difference, which is always refused.
- **Reference machine**: Jake's Mac, as reported by the demo's metrics export (Dec 2, 2026). These values seed `bench/reference-machine.json`. The first `pnpm bench doctor` on the machine fills in the remaining fields and writes the first fingerprint, which starts epoch 1.

  | Field | Value | Source |
  |---|---|---|
  | Chip | Apple M2 Max | Demo export |
  | GPU renderer | ANGLE on Metal, Apple M2 Max | Demo export (`WEBGL_debug_renderer_info`) |
  | OS | macOS (version and build not in the export) | `sw_vers` at first `doctor` |
  | Model identifier, core counts, RAM | Not in the export. The screen size suggests a 16-inch MacBook Pro | `sysctl hw.model`, `hw.perflevel0/1.physicalcpu`, `hw.memsize` at first `doctor` |
  | Display | Built-in Retina, ProMotion panel (120 Hz maximum), 2056 × 1329 CSS px "looks like" resolution, DPR 2 | Demo export (`screen.width/height`, `devicePixelRatio`) |
  | Refresh rate for benchmarks | **Fixed 60 Hz** (the export shows the everyday 120 Hz ProMotion setting) | `system_profiler SPDisplaysDataType` and an rAF probe (§7.2) |
  | Browser | The export came from **Chrome 158**. Benchmark runs use the Playwright-pinned Chromium, and its exact build goes into the fingerprint. Ideally pin a Playwright release whose Chromium matches 158, so benchmark numbers reflect the browser Jake uses every day | `navigator.userAgentData` / CDP `Browser.getVersion` |
  | CPU throttle | 4× (default, §4.8) | Runner |

  The benchmark window (1600 × 1000 CSS px at DPR 2) fits on the 2056 × 1329 screen with room for the menu bar and Dock.
  - **Changes that make a new fingerprint**: a different Chrome major version, a different scaled resolution, or an external display. The `history` chart marks each new fingerprint.
  - **Changes that make a new epoch only**: a macOS minor update or a Chromium patch update, recorded through `pnpm bench epoch`.
- **Run conditions**: power source and charge, Low Power Mode, thermal pressure before and after (`pmset -g therm`, plus `ProcessInfo.thermalState` through a tiny helper), calibration score, background CPU load, uptime, flags, DPR, CPU throttle rate requested and measured (§4.8), driver, clock mode.
- **Data**: per-frame stage timings and counters (compact typed-array encoding), per-event latencies, heap samples, summary statistics, budget verdicts, correctness hash.
- **Artifacts**: paths to traces, profiles and snapshots when present.

A macOS, Chromium or Playwright upgrade changes the fingerprint and starts a new **epoch**. `pnpm bench epoch` re-runs the `smoke` set on the old and new setup where possible and records the shift, so the history chart can annotate it.

### 6.2 Storage (decision B2)
- Results live **outside the repository**, in `~/glyphpad-bench/` (overridable with `GLYPHPAD_BENCH_DIR`), so they survive branch switches, worktrees and re-clones:
  ```
  ~/glyphpad-bench/
    runs/<yyyy-mm-dd>/<run-id>.json.gz     raw records
    artifacts/<run-id>/                     traces, profiles, snapshots (pruned after 60 days unless pinned)
    baselines/<name>.json                   named baseline → run ids per scenario
    fixtures/                               generated fixtures by hash
    index.duckdb                            summaries for history and queries
  ```
- `index.duckdb` is rebuilt from `runs/` at any time (`pnpm bench reindex`), so raw records are the source of truth.
- Backup: optionally commit `runs/` and `baselines/` (not artifacts) to a small private git repository, or copy them to cloud storage. Recommended: a private git repo, which also gives a history of baselines.

### 6.3 Comparison
- **Counters**: exact comparison against `expect` values, or against the other side for counters without a fixed expectation. Any allocation on a zero-allocation scenario is a failure.
- **Timings (A/B)**: both builds are run in alternation (A B A B…, a fresh browser per run, a cool-down between runs). The default is 7 runs per side at the default 4× throttle and 5 at `--cpu-throttle 1`, because throttled runs are noisier (§4.8). The tool reports the ratio of medians of run-level p50 and p95 with a 95% bootstrap confidence interval:
  - **Slower**: the interval's lower bound is above the threshold (default +5% for micro, +10% for frame-CPU p95, +1 ms absolute for latency p95).
  - **Faster**: the upper bound is below −5%.
  - Otherwise **no detectable change**, with the interval shown so the resolution is visible.
- **Against a stored baseline**: allowed only with the same fingerprint, and the report adds a warning that thermal and background conditions may differ. If the result looks like a regression, confirm it with a fresh A/B.
- **Budgets**: every run also reports pass/fail against `budgets.ts`, independent of any baseline.

### 6.4 Reports and charts (local)
- **Terminal summary** after each command: changed metrics with ratio, interval and verdict; unchanged metrics collapsed.
- **Run and comparison report**: a static HTML file in the results directory (frame-CPU histograms, per-stage stacked bars, counter timelines, latency CDF, links to trace and profile), opened with `pnpm bench report <run|comparison>`.
- **History**: `pnpm bench history <scenario> [--metric frameCpu.p95]` writes a local HTML chart (uPlot) of a metric over time for the current fingerprint, with commit labels, epoch boundaries, baseline markers and the budget line.

## 7. CI tests versus local benchmarks

**Nothing timing-based runs in CI** (decisions B4, B5). CI keeps the deterministic tests from §19 of the architecture plan as ordinary Vitest/Playwright tests on SwiftShader:
- the zero-allocation suites (600 steady-state frames, keystroke path from keys to `view.exec`, pass rendering; §3.4, §3.5);
- GL-call spy tests (zero-overhead pass rule, draw-call and target counts, no leaked GL objects after context loss or destroy);
- counter expectations of the † scenarios in §2, run in lockstep mode with in-page injection. They import the same scenario definitions and `expect` blocks, and assert only exact counters (allocations, upload bytes per stream, draw calls, dirty rows, transactions per frame, frames scheduled when idle);
- leak tests (pool handles, detached DOM, listeners after `destroy()`; memlab may be used here as a pass/fail check);
- the production bundle test for bench and dev hooks.

These tests have fixed expectations, no baselines, no timing thresholds and no comparison step. A failure means a real behaviour change, not noise. Timing, latency, GPU time and the comparisons in §6 are run only by hand on the Mac.

### 7.1 Local workflow and commands
| Task | Command |
|---|---|
| List scenarios and sets | `pnpm bench list [--set smoke]` |
| Check the machine is quiet | `pnpm bench doctor` (preflight from §7.2; also runs automatically before each command and stores the result) |
| Run a set or scenario | `pnpm bench run smoke` · `pnpm bench run scroll/fling --runs 9` · `pnpm bench run 'type/*'` · `pnpm bench run smoke --cpu-throttle 1` (unthrottled; the default is 4×, §4.8) |
| Record a baseline | `pnpm bench baseline save m3-exit --set full` (runs the set and names the result) · `pnpm bench baseline list` |
| Compare with a baseline | `pnpm bench compare m3-exit [--set smoke]` (runs the current tree, compares, warns that a fresh A/B is the decisive check) |
| A/B two refs | `pnpm bench ab main HEAD --set smoke` · `pnpm bench ab <sha1> <sha2> scroll/wheel-steady` (builds each ref in its own git worktree under `.bench/worktrees/`, then runs interleaved) |
| A/B the working tree | `pnpm bench ab HEAD --worktree scroll/wheel-steady` (committed HEAD versus uncommitted changes) |
| Iterate on one scenario | `pnpm bench watch scroll/wheel-steady --against before-opt` (rebuilds on save, reruns, prints the delta against a named baseline) |
| Profile | `pnpm bench run scroll/wheel-steady --profile [--heap-snapshot=before,after]` · `pnpm bench diff-profile <runA> <runB>` · `pnpm bench open-trace <run>` |
| Investigate interactively | `pnpm bench open scroll/wheel-steady` (demo with `?bench=`, HUD and replay controls) |
| Bisect | `pnpm bench bisect scroll/wheel-steady --good <sha> --bad <sha> [--metric frameCpu.p95]` (drives `git bisect run` with an A/B verdict against the good commit at each step) |
| Microbenchmarks | `pnpm bench micro [pattern]` · `pnpm bench micro --ab main` |
| History and reports | `pnpm bench history <scenario>` · `pnpm bench report <run>` |
| Competitors | `pnpm bench compete --set compete` (§8) |

**Typical loop**: `doctor` → `baseline save before-x --set smoke` (or rely on `ab`) → change code → `watch` the scenario you're working on → `ab main HEAD --set smoke` before merging → at milestone exits, `baseline save mN-exit --set full`.

### 7.2 Noise control on a laptop
`pnpm bench doctor` checks these and refuses to start (or flags the run with `--allow-noisy`) when one fails:
- **Power**: on AC power, battery above 80%, Low Power Mode off (`pmset -g`), and the same "High Power"/automatic energy mode setting as the fingerprint.
- **Thermals**: thermal pressure nominal before each run (`pmset -g therm` shows no CPU speed limit; `thermalState` is `nominal`). Runs are separated by a cool-down (default 20 s, longer after soaks), and a run whose thermal state rose during measurement is flagged. Keep the lid open on a hard surface; note an external display in the fingerprint.
- **Background apps**: total CPU from other processes below a threshold (for example 5% over 10 s via `ps`/`top`), and a warning list of known noisy processes (Spotlight `mds`/`mdworker`, Time Machine `backupd`, cloud sync clients, Docker, other browsers, video calls). Recommended session routine: quit other apps, enable a Focus mode to silence notifications, pause Time Machine and sync clients.
- **Display**: the built-in ProMotion display must be set to a fixed 60 Hz (steps in §4.5). `doctor` checks this two ways:
  1. **OS setting**: it parses `system_profiler SPDisplaysDataType -json` for the built-in display's current mode. It requires a 60 Hz refresh (60.00, not 59.94, and not ProMotion) and a 2056 × 1329 "looks like" resolution. If a macOS version stops reporting the refresh rate there, this check is marked unavailable and the rAF probe decides.
  2. **What the browser sees**: in the benchmark window it records rAF timestamps for 2 s and requires a median interval of 16.7 ms ± 0.3 ms, with fewer than 2% of intervals near 8.3 ms. A 120 Hz or variable mode fails this check even if the OS check passed.

  Both results, the parsed mode string and the rAF median go into the run record. The fingerprint stores "built-in display, 2056 × 1329, DPR 2, 60 Hz fixed". A session where the checks disagree, or that runs on an external display, gets a different fingerprint, so it is never compared with reference-machine baselines.
- **Sleep and App Nap**: the CLI runs under `caffeinate -dimsu`; the Chromium window stays frontmost and visible, launched with `--disable-renderer-backgrounding --disable-background-timer-throttling --disable-backgrounding-occluded-windows`. Don't touch the machine during a run.
- **Browser**: Playwright-pinned Chromium, fresh profile per run, `--no-first-run --disable-extensions`, fixed window size and position on the built-in display.
- **Calibration**: a fixed CPU micro-benchmark plus a fixed GPU draw loop, run in the bench page at the start of every session and between A/B rounds.
  - **Throttle check**: `doctor` runs the CPU probe once at 1× and once at the session's rate. The measured ratio must be within ±10% of the requested rate (3.6–4.4 at the default 4×); otherwise throttling isn't being applied correctly and the session stops. The measured ratio is stored in each run record.
  - **Noise check**: each probe score is compared with the rolling median for the same fingerprint, which includes the rate. The tolerance is 3% at 1× and 5% at 4× (scaled linearly for other rates), since throttling adds jitter. A score outside it marks the session as noisy.
  - The GPU draw loop isn't affected by throttling and keeps the 3% tolerance at every rate.
- **Statistics**: warm-up frames or iterations before measuring (JIT tier-up), several short runs rather than one long one, interleaved A/B, outliers kept and reported.
- **Observer effect**: measurement runs carry no tracing, user-timing marks, GL spy or heap sampling (Principle 5).

### 7.3 Reproducing a regression
1. Find it: a budget failure in a run, a slower verdict from `ab`, or a step in `history`.
2. Confirm with a fresh interleaved A/B on a quiet machine: `pnpm bench ab <good> <bad> <scenario> --runs 9`.
3. Narrow with `pnpm bench bisect`.
4. Explain with `--profile` on both sides, `diff-profile`, and Perfetto; check the counters in the run report first, since a changed counter (more dirty rows, more uploads) usually explains a timing change without profiling.
5. Lock it in: if the cause is deterministic (an allocation, an extra upload or draw call), add or tighten an `expect` on the scenario so the CI test catches it next time.

## 8. Comparison runs against CodeMirror 6 and Monaco

**Purpose**: check that glyphpad's architecture delivers its advantage (huge files, long lines, many cursors, latency) and find where it doesn't. Run by hand on the Mac, at milestone exits from M3 onward or when investigating a specific scenario.

- **Adapters** implement one interface (`load(doc)`, `setSelections`, `addCursors(n)`, `focus`, `scrollTo`, `setLanguage`, `setTheme`, `destroy`) for glyphpad, CodeMirror 6 (`@codemirror/view` + a Lezer language) and Monaco (`monaco-editor` with its built-in tokenizer). Versions are pinned and recorded in the run.
- **Driver**: CDP input only (in-page injection is glyphpad-specific), realtime mode, headed.
- **Shared metrics only**: `EventLatency` input-to-paint, main-thread busy time per frame and long tasks (trace), presented-frame intervals, heap and DOM node count, startup to first paint, memory after load. glyphpad's `view.stats` numbers are shown separately as extra detail.
- **Fairness rules**: the same font file, size and line height; comparable dark themes; each editor's standard JS highlighting on; default configurations, plus a documented "tuned" configuration per editor where a known setting matters (for example Monaco's large-file optimizations and `multiCursorLimit`); identical window and DPR. When an editor refuses or caps a case (a cursor limit, a tokenization line-length limit), the report says so instead of dropping the row.
- **`compete` set**: `doc/open-1m`, `doc/minified-line`, `scroll/wheel-steady`, `scroll/fling`, `type/human`, `type/paste-large`, `type/multi-cursor` (1k, 10k), `sel/drag-autoscroll`, `hl/storm`, `life/startup`, `life/teardown-cycle`.
- **Output**: a local HTML table (median and p95 per editor) plus the methodology notes, stored like any comparison. Whether to publish it is decision B6.

## 9. Fit with the milestones

Each milestone exit ends with `pnpm bench baseline save mN-exit --set full` on the Mac (from M2 on), so later work always has a named reference point.

| Milestone | Benchmark work | Exit check |
|---|---|---|
| **M0** | `packages/bench` skeleton, result schema, fingerprint and `doctor`, tinybench micro suite; D1 piece tree vs rope and D16 line-table/frame-loop spikes as micro and skeleton scenarios | D1 and D16 decisions cite run records |
| **M1** | Micro for ChangeSet, SelectionSet, RangeSet, line table; Node allocation micro-checks; `budgets.ts` | Micro baseline `m1-exit` |
| **M2** | In-browser runner, lockstep and realtime clocks, in-page injection, `.gpt` traces and recorder, counters and GL spy; CI counter tests for the † scenarios; `doc/*`, `scroll/*`, `gpu/no-pass`, `gpu/atlas-thrash`, `life/startup`; `ab`, `baseline`, `history` commands | The §20 M2 exit ("60 fps, 4 ms") measured by `scroll/wheel-steady` and `doc/minified-line` |
| **M3** | CDP driver, `EventLatency` extraction, `type/*`, `scroll/page-repeat`, `soak/typing-5m`; first competitor runs on typing and scrolling | Keystroke p95 < 8 ms (per B9) |
| **M4** | `keys/*` scenarios and micro; `keys/e2e` in the demo | < 2 µs per keydown; 0 allocations (CI test) |
| **M5** | `sel/*`, `type/multi-cursor` | 10k-cursor edit budgets |
| **M6** | `deco/*`, `plug/*`, `gpu/motion-blur`, `gpu/pass-chain`, `life/teardown-cycle` with memlab | Plugin overhead slope; zero-overhead pass checks (CI test) |
| **M7** | `hl/*`, `soak/mixed-30m`; full `compete` set | §20 M7 exit ("10 MB JS, no keystroke regression") measured by `type/human` + `hl/storm` |
| **M8** | `doc/soft-wrap`, `doc/fold-storm`, `gpu/context-loss`, `gpu/canvas2d`, `gpu/zoom-storm`, `life/many-editors` | Context-loss restore time and Canvas2D numbers recorded; per-editor vs shared-context costs recorded (B8) |
| **M9** | Tuning pass driven by `history` and A/B; final `compete` report | All §1 targets met on the Mac (per B9) in a `full` run |

## 10. Open decisions

**Resolved**
- **B4 Reference hardware** (*resolved*): one reference machine, the user's Mac laptop. No lab machines or GPU runners.
- **B5 Where benchmarks run** (*resolved*): never automatically in CI. CI runs only deterministic tests (§7); every timing run is manual and local.
- **B8 WebGL contexts for many editors** (*resolved*): Device/Surface separation. v1 uses one WebGL context per editor, and an opt-in shared mode lets many editors share one context. The design is in the architecture plan ([`plan.md`](./plan.md)). `life/many-editors` measures both modes.
- **B9 Budgets on a fast laptop** (*resolved*): §1 targets a "mid-range laptop", which is no longer measured.
  - Benchmark sessions run with the display pinned to **60 Hz**, matching the 16.7 ms frame that §1 and §3.1 assume. `doctor` refuses to start at any other rate (§4.5, §7.2).
  - Timed runs use **4× CPU throttling by default** through CDP `Emulation.setCPUThrottlingRate({ rate: 4 })`; `--cpu-throttle 1` turns it off. Main-thread budgets are judged as written at 4×, GPU budgets as written at any rate, and other rates are informational (§4.8). The rate is part of the fingerprint, so only same-rate runs are compared.

**Open**
- **B1 Counters in production**: keep the §4.6 per-frame counters always on (a few integer increments; useful for host telemetry and the `budgetexceeded` event) or only in `__BENCH__` and test builds. *Recommend always on*, verified free by a paired run.
- **B2 Result storage backup**: results live in `~/glyphpad-bench/` either way. Back up `runs/` and `baselines/` to a small private git repository (recommended), to cloud storage, or not at all.
- **B3 Micro tool**: tinybench via `vitest bench` for the committed suite with mitata for ad-hoc work (recommended), or mitata everywhere.
- **B6 Competitor results**: keep internal, or publish with the methodology. Publishing invites scrutiny of fairness and needs the "tuned" configurations reviewed by someone who knows each editor.
- **B7 Non-Chromium coverage**: Safari and Firefox are available on the Mac but can't give CDP traces or heap sampling. Options: occasional manual runs of the `smoke` set with rAF, long-task and (where supported) Event Timing metrics only (recommended), or Chromium only until after 1.0.
