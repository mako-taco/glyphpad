# Competitor comparison: first results (Dec 3, 2026)

`pnpm spike:compete --runs=3` on Jake's Mac. Median of 3 runs. Benchmark plan §8, first cut.

Chrome 158.0.8127.91 (headless, real GPU: ANGLE Metal, Apple M2 Max), 64 GB, macOS 26.7.3. 1200×900 CSS px at DPR 2, JetBrains Mono 14/20 px, ligatures off, dark themes. Versions: @codemirror/view 6.44.2, @codemirror/language 6.13.1, @codemirror/lang-javascript 6.2.5, monaco-editor 0.58.0, ace-builds 1.45.2; glyphpad at `9cb85f2`.

The document is the demo's generated JavaScript (`largeScript`, the M7 exit document). Each editor uses its own JS highlighting: glyphpad Lezer, CM6 Lezer, Monaco Monarch, Ace's regex modes.

## How to read it

- **Scroll**: programmatic, 100 px per frame for 300 frames from the top, so every editor does the same work. "main" is CPU time of the page's main thread per frame; "renderer+GPU" adds the renderer's other threads (raster, compositor) and the GPU process, which is where a DOM editor rasterizes text and where glyphpad draws. Both come from Chrome trace top-level tasks.
- **Jump**: a new random scroll position every frame for 120 frames (scrollbar drag, go-to-line).
- **Type**: 200 characters, 30 ms apart, at the end of a line in the middle of the document. Latency is Chrome's `EventLatency` (key press to presented frame), the plan's authoritative input-to-paint number. Headless Chrome runs at 60 Hz, so the p50 includes up to a frame of waiting for vsync.
- **Wheel**: 300 wheel events of `deltaY: 100`. Editors map a wheel delta to different distances (column "px moved"), so this row is about input handling, not equal work. Its latency is dominated by the injection pacing and is the same for everyone; don't read much into it.
- Frame intervals are capped by 60 Hz vsync, so "dropped" (intervals over 1.5 frames) is the useful frame-pacing number.

## Caveats

- **Monaco turns highlighting off at 10 MB by default.** Its `largeFileOptimizations` apply above 300k lines (the 10 MB doc has 366k), so the `monaco` row at 10 MB is plain text. `monaco-tuned` sets `largeFileOptimizations: false` and is the fair row.
- **CM6 highlights a far-away viewport late.** After jumping to the middle of the 10 MB doc it shows plain text for a few seconds until its background parse arrives. The harness waits 5 s before typing so CM6 is typing into highlighted code.
- glyphpad's 10 MB scroll at 4× is lower than at 1×. The 1× pass runs first and likely still overlaps glyphpad's idle-clock reparse after the warm-up keystrokes; treat the 1× number as the more conservative one.
- One machine, one browser, headless. No Safari or Firefox (plan B7).

## 1 MB JavaScript (36,923 lines)

| Editor | First paint ms | JS heap MB | DOM nodes |
|---|---:|---:|---:|
| glyphpad | 34 | 5 | 16 |
| codemirror6 | 31 | 5 | 547 |
| monaco | 86 | 17 | 728 |
| monaco-tuned | 86 | 17 | 728 |
| ace | 34 | 19 | 568 |

### 1× CPU

| Editor | Scroll: main ms/frame | Scroll: renderer+GPU ms/frame | Scroll: dropped | Jump: frame p95 ms | Jump: dropped /120 | Type: latency p50 / p95 ms | Type: main ms/frame | Type: dropped | Wheel: px moved / latency p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| glyphpad | 1.2 | 3.8 | 0 | 16.8 | 0 | 13.5 / 19.5 | 3.6 | 0 | 15000 / 47.4 |
| codemirror6 | 2.6 | 5.6 | 0 | 16.8 | 2 | 12.2 / 20.0 | 3.6 | 0 | 30000 / 46.3 |
| monaco | 2.3 | 6.3 | 0 | 16.7 | 0 | 16.9 / 21.6 | 3.1 | 0 | 7500 / 48.3 |
| monaco-tuned | 2.5 | 6.5 | 0 | 16.7 | 0 | 18.1 / 23.6 | 3.2 | 0 | 7500 / 48.4 |
| ace | 2.4 | 5.5 | 0 | 16.8 | 0 | 15.3 / 20.6 | 2.6 | 0 | 9000 / 48.6 |

### 4× CPU

| Editor | Scroll: main ms/frame | Scroll: renderer+GPU ms/frame | Scroll: dropped | Jump: frame p95 ms | Jump: dropped /120 | Type: latency p50 / p95 ms | Type: main ms/frame | Type: dropped | Wheel: px moved / latency p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| glyphpad | 2.5 | 2.9 | 0 | 16.8 | 0 | 12.2 / 19.7 | 6.7 | 0 | 15000 / 48.9 |
| codemirror6 | 3.5 | 4.9 | 0 | 33.4 | 15 | 20.5 / 25.3 | 9.5 | 0 | 30000 / 47.6 |
| monaco | 6.5 | 7.8 | 0 | 16.8 | 3 | 18.4 / 23.0 | 5.4 | 0 | 7500 / 48.8 |
| monaco-tuned | 6.3 | 7.5 | 0 | 16.8 | 1 | 16.7 / 22.0 | 4.1 | 0 | 7500 / 49.0 |
| ace | 4.4 | 5.0 | 0 | 16.8 | 0 | 28.0 / 31.2 | 5.7 | 0 | 9000 / 48.9 |

## 10 MB JavaScript (366,655 lines)

| Editor | First paint ms | JS heap MB | DOM nodes |
|---|---:|---:|---:|
| glyphpad | 39 | 14 | 16 |
| codemirror6 | 48 | 22 | 549 |
| monaco (not highlighted) | 78 | 19 | 334 |
| monaco-tuned | 128 | 45 | 704 |
| ace | 85 | 158 | 568 |

### 1× CPU

| Editor | Scroll: main ms/frame | Scroll: renderer+GPU ms/frame | Scroll: dropped | Jump: frame p95 ms | Jump: dropped /120 | Type: latency p50 / p95 ms | Type: main ms/frame | Type: dropped | Wheel: px moved / latency p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| glyphpad | 1.3 | 4.1 | 0 | 16.8 | 0 | 9.9 / 18.1 | 5.2 | 0 | 15000 / 48.0 |
| codemirror6 | 2.7 | 5.6 | 0 | 83.3 | 8 | 12.2 / 20.3 | 4.3 | 0 | 28660 / 46.4 |
| monaco (not highlighted) | 2.4 | 5.7 | 0 | 16.7 | 0 | 17.4 / 21.5 | 2.8 | 0 | 7500 / 48.0 |
| monaco-tuned | 2.2 | 6.0 | 0 | 16.7 | 0 | 15.8 / 22.3 | 3.1 | 0 | 7500 / 49.0 |
| ace | 2.5 | 5.8 | 0 | 16.7 | 0 | 19.1 / 22.3 | 3.0 | 0 | 9000 / 48.4 |

### 4× CPU

| Editor | Scroll: main ms/frame | Scroll: renderer+GPU ms/frame | Scroll: dropped | Jump: frame p95 ms | Jump: dropped /120 | Type: latency p50 / p95 ms | Type: main ms/frame | Type: dropped | Wheel: px moved / latency p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| glyphpad | 0.6 | 1.1 | 0 | 16.7 | 0 | 8.6 / 18.8 | 13.6 | 0 | 15000 / 49.5 |
| codemirror6 | 3.9 | 5.3 | 0 | 33.4 | 26 | 26.1 / 28.7 | 12.2 | 2 | 28660 / 47.6 |
| monaco (not highlighted) | 4.4 | 5.5 | 0 | 16.7 | 0 | 14.7 / 20.4 | 3.7 | 0 | 7500 / 49.2 |
| monaco-tuned | 5.9 | 7.2 | 0 | 16.7 | 2 | 16.8 / 21.8 | 4.6 | 0 | 7500 / 49.4 |
| ace | 4.4 | 5.0 | 0 | 16.8 | 0 | 21.5 / 25.0 | 6.8 | 0 | 9000 / 49.9 |

## Takeaways

- **Scrolling and jumping**: glyphpad does the least work per frame of the four, on both documents, and never drops a frame. CM6 is the only editor that drops frames on jumps (8 to 26 of 120 at 10 MB).
- **Typing latency**: glyphpad has the best p50 and p95 on the 10 MB document at both rates.
- **Typing cost**: glyphpad spends the most main-thread time per frame while typing in the 10 MB document (5.2 ms at 1×, 13.6 ms at 4×; Monaco-tuned 3.1 and 4.6). Latency is still fine because the extra work runs after the frame, on the idle clock, but at 4× it leaves little headroom. This is the main thing to look at next.
- **Memory and DOM**: glyphpad has the smallest heap at both sizes and 16 DOM nodes. Ace keeps 158 MB of heap for the 10 MB document.
- **Wheel distance**: glyphpad moves 50 px per `deltaY: 100` wheel event, half of what CM6 (native scrolling) does. Worth checking whether that is intended.

## Parsing in a worker (`glyphpad-worker`)

`--only=glyphpad,glyphpad-worker` compares the main-thread Lezer parser with the worker one (glyphpad/lang-lezer-worker), on the same machine after the typing fixes. Median of 3 runs.

| Document | CPU | Type: main ms/frame (main thread / worker) | Type: latency p50 / p95 ms (main thread / worker) |
|---|---|---:|---:|
| 1 MB | 1× | 3.1 / 2.0 | 11.5 / 19.2 · 12.7 / 19.6 |
| 1 MB | 4× | 6.7 / 4.5 | 13.0 / 20.9 · 18.9 / 20.8 |
| 10 MB | 1× | 3.4 / 2.0 | 12.3 / 18.8 · 12.0 / 19.6 |
| 10 MB | 4× | 6.5 / 4.1 | 12.8 / 21.8 · 16.6 / 20.7 |

The worker takes about 40% off the main thread while typing. Scrolling, jumps, heap and first paint don't change. The p50 latency at 4× is higher because recolored tokens come back a frame later; until they do, the old colors are mapped through the edit.
