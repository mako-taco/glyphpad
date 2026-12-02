# Demo metrics export

The demo can record a session of frame timings and raw input, then export it as JSON and as a
plain-text summary to paste into chat.

## Recording

- Click **● Record** in the header, or press **⌥⇧R** (Alt+Shift+R). Press it again to stop.
- Or open the page with `?record` to start recording on load, or `?record=10` to stop by itself
  after 10 seconds. URL parameters combine, e.g. `?doc=lines&record=10`; `?blur` or `?blur=0.6`
  turns on the motion blur with that strength.
- Recording stops by itself after 5 minutes.

When it stops, a panel shows the summary with **Download JSON** and **Copy summary** buttons. While
recording, the recorder runs one `requestAnimationFrame` callback per display frame. It only reads
the editor's stats ring, so the editor's own frames run unchanged. Turn the stats overlay off for the
cleanest numbers; the export records whether it was on.

## Summarizing an export

```sh
pnpm metrics:summary glyphpad-metrics-*.json            # the same text as "Copy summary"
pnpm metrics:summary export.json --json --worst=10      # machine-readable, 10 worst frames
```

The summary gives p50/p95/p99/max of the display-frame interval and of editor CPU per frame, p95 per
stage, long and dropped frames, uploads per frame, the wheel event rate and delta distribution, and
the worst frames with their CPU time, uploads, wheel events, scroll movement and any overlapping
Long Animation Frame. The code is in `src/metrics/summary.ts`.

## JSON schema (`glyphpad-demo-metrics`, version 1)

The types in `src/metrics/schema.ts` are the source of truth. Adding a field keeps `version`;
renaming or removing a field, or changing what it means, bumps it. All times are milliseconds since
recording started, unless the field says otherwise.

| Field | Meaning |
| --- | --- |
| `schema`, `version` | `"glyphpad-demo-metrics"`, `1` |
| `recordedAt` | ISO 8601 wall-clock start time |
| `durationMs` | Session length |
| `env` | Environment, see below |
| `stageNames` | Names of `frames[].stages`: the frame stages of plan §3.1 (`sample` … `dom`) |
| `counterNames` | Names of `frames[].counters`: the benchmark plan §4.6 per-frame counters. The first seven are GPU upload bytes (`uploadBytes.cell`, `.glyph`, `.fg`, `.rows`, `.rects`, `.atlas`, `.glyphTable`) |
| `ticks[]` | One per display frame (a recorder rAF callback): `t` rAF timestamp, `dt` interval since the previous tick (0 for the first), `editorFrames` editor frames run in it, `wheelEvents` wheel events dispatched since the previous tick |
| `frames[]` | One per editor frame, read from `view.stats`: `tick` index into `ticks`, `cpuMs` editor main-thread CPU, `stages` per-stage CPU ms, `counters` per-frame counters, `scrollTop`/`scrollLeft` after the frame (CSS px) |
| `wheel[]` | Every wheel event on the page: `t` event `timeStamp`, `tick` index of the next display frame, `deltaX`/`deltaY`/`deltaZ`, `deltaMode` (0 pixel, 1 line, 2 page), `wheelDeltaX`/`wheelDeltaY` (legacy values or `null`), `shiftKey`, `ctrlKey`, `cancelable`, `defaultPrevented` (whether the editor took the event) |
| `longAnimationFrames[]` | Long Animation Frames API entries (Chrome 123+): `start`, `duration`, `blockingDuration`, `renderStart`, `styleAndLayoutStart`, and `scripts[]` with `invoker`, `sourceURL`, `duration`, `forcedStyleAndLayoutDuration` |

`env` holds `userAgent`, `platform`, `webglVendor` and `webglRenderer` (the unmasked values from
`WEBGL_debug_renderer_info` when available), `webglVersion`, `dpr`, `refreshHz` (estimated from the
median tick interval), `screen` and `viewport` (CSS px), `canvas` (backing store `width`/`height` in
device px, `cssWidth`/`cssHeight`), `font` (`family`, `sizePx`, `cellW`, `lineH` in device px),
`doc` (`key`, `lines`, `chars`), `statsOverlay`, `prefersReducedMotion`, `url`, and `effects`
(`motionBlur`: the blur strength when recording stopped, or `null` when it was off; absent in
exports from before GPU passes).

GPU passes add three counters at the end of `counterNames`: `passes` (plugin passes run in the
frame), `activeHolds` (frame holds, plan §7.5.4) and `gpuPassUs` (GPU time of the post chain in µs
from `EXT_disjoint_timer_query_webgl2`, a few frames late; −1 while unknown, 0 when no pass ran).
`targetsAlive` counts the offscreen render targets of the passes. The summary reports frames with
passes separately: their CPU time, GPU time when the browser exposes timer queries, and the
display-frame intervals, long frames and dropped frames of the display frames they ran in.

### Coalesced and momentum events

Browsers don't expose these directly, so they're derived from the raw events:

- **Coalesced**: Chrome merges wheel events that arrive within one frame into one event, delivered
  just before the frame. `ticks[].wheelEvents` and `wheel[].tick` show how many events reached each
  frame. `WheelEvent` has no `getCoalescedEvents()`.
- **Momentum**: macOS inertial scrolling arrives as ordinary wheel events with no phase field in
  Chrome. The summary splits events into gestures at gaps over 150 ms. It counts a gesture's events
  after its peak delta as a momentum tail when they mostly decay and end below a quarter of the
  peak. This is a heuristic and is labelled "inferred" in the summary.
- **Device**: fractional pixel deltas usually mean a trackpad. The legacy `wheelDeltaY` is kept raw,
  but it doesn't identify a notched wheel: Chrome reports it as −40 × `deltaY` for pixel deltas.
