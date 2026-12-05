<!-- order: 5 -->
# GPU render passes

Because glyphpad draws with WebGL2, plugins can add their own shaders: passes inside the scene (under or over the text) and full-screen post-processing over the finished frame. Motion blur while scrolling, CRT and glow effects, a GPU minimap, heatmaps and transitions are all render passes. `@glyphpad/motion-blur` is one, built only on the public API.

The extension point costs nothing until you use it: without an enabled post pass the editor draws straight to the canvas, exactly as it would without `glyphpad/gpu`.

## A post-processing pass in a few lines

`fullscreenPass` covers the common case: one fragment shader over the editor's output.

```ts
import { EditorState, EditorView } from 'glyphpad';
import { fullscreenPass } from 'glyphpad/gpu';

const tint = new Float32Array([1.0, 0.95, 0.85]);

const sepia = fullscreenPass({
  id: 'sepia',
  stage: 'post',
  region: 'text',
  uniforms: { uTint: tint },
  fragment: /* glsl */ `#version 300 es
    precision highp float;
    #include <glyphpad/frame>
    uniform sampler2D uInput;
    uniform vec3 uTint;
    in vec2 vUV;
    out vec4 outColor;
    void main() {
      vec4 c = texture(uInput, vUV);
      float grey = dot(c.rgb, vec3(0.299, 0.587, 0.114));
      outColor = vec4(mix(c.rgb, grey * uTint, 0.8), c.a);
    }`,
});

new EditorView({ parent: document.body, state: EditorState.create({ doc: 'hello', extensions: [sepia] }) });
```

The pass reads the previous stage's output as `uInput` (and the untouched scene as `uScene`), gets `vUV` from the built-in full-screen vertex shader, and writes `outColor`. Uniforms are typed arrays you own: change their contents and the next frame uses them.

`fullscreenPass` options:

| Option | Meaning |
|---|---|
| `id` | Unique name, used in stats, errors and holds |
| `fragment` | GLSL ES 3.00 fragment shader |
| `stage` | Where the pass runs (see [Stages](#stages)); default `'post'` |
| `region` | `'text'` (text area and gutter) or `'all'`; outside the region the input passes through |
| `order` | Order within the stage |
| `uniforms` | `{ name: Float32Array \| Int32Array }`, uploaded each frame the pass runs |
| `update(frame, uniforms, view)` | Fill uniforms from the frame each time the pass runs |
| `enabled(frame, view)` | A cheap per-frame gate; while it returns false the pass costs nothing |
| `includeChrome` | Post passes only: also process the scrollbars |
| `fallback2d(ctx2d, frame)` | An approximation drawn with Canvas2D when WebGL2 isn't available |
| `dispose(ctx)` | Extra cleanup when the pass is removed |

## Stages

```text
scene:    backgrounds → [scene:afterBackground] → text → [scene:afterText] → decorations → cursors → [scene:overlay]
post:     scene texture → post pass 1 → post pass 2 → … → canvas
chrome:   scrollbars (after post, unless a pass sets includeChrome)
```

Scene passes draw into whatever target is current and add no offscreen cost. Post passes make the scene render into an offscreen texture, then run in a chain where each pass's input is the previous pass's output. Offscreen targets are released two seconds after the last post pass turns off, so a toggled effect doesn't thrash allocation.

## Frame data

Every pass gets the same per-frame data, on the CPU as `FrameInfo` and in GLSL as the `frame` uniform block from `#include <glyphpad/frame>`:

| Field | Meaning |
|---|---|
| `time`, `deltaTime`, `frameIndex` | Seconds since the view was created, seconds since the last frame (capped at 0.1), frame counter |
| `viewport`, `viewportDevice`, `dpr` | Canvas size in CSS and device px, device pixel ratio |
| `textRect` | The text area in device px |
| `scroll`, `scrollDelta`, `scrollVelocity` | Scroll offset, change this frame, and smoothed velocity in CSS px/s that decays to 0 after scrolling stops (it covers wheel, scrollbar drags and programmatic scrolling alike) |
| `cellSize`, `lineHeight` | Grid metrics in device px |
| `mainCursor` | Top-left of the main caret's cell in device px |
| `focused`, `reducedMotion` | Focus, and the user's `prefers-reduced-motion` setting |
| `quality` | An adaptive hint from 0 to 1, lowered when passes go over budget; use it to reduce taps or resolution |
| `themeBackground`, `themeForeground` | Theme colors as RGBA 0 to 1 |

`FrameInfo` is borrowed: read it during the call, don't keep it.

## Animating

The editor draws only when something changes. A pass that animates on its own, like a blur that fades out after scrolling stops, keeps frames coming with a hold:

```ts
import type { EditorView, FrameHold } from 'glyphpad';
declare const view: EditorView;

const hold: FrameHold = view.holdFrames('myEffect'); // frames run every animation frame
// … later, when the animation has settled:
hold.release();
```

Holds are counted per id, and frames stop for a view that's hidden or scrolled off screen. Always release a hold when your pass is disabled or removed; `dispose` is the place for the last one.

## Worked example: motion blur

`@glyphpad/motion-blur` blurs the text along the scroll direction by as far as it moved this frame (`scrollDelta`, not the smoothed `scrollVelocity`, which lags behind an eased scroll), then switches off, so the final frame is pixel-identical to an editor without it. It's allocation-free per frame and off under `prefers-reduced-motion`.

```ts
import { motionBlur } from '@glyphpad/motion-blur';

const blur = motionBlur({ strength: 0.5, maxPx: 16, minVelocity: 400 });
```

Its core, slightly simplified:

```ts
import type { EditorView, Extension, FrameHold, FrameInfo } from 'glyphpad';
import { fullscreenPass } from 'glyphpad/gpu';

export function motionBlur(strength = 0.5, maxPx = 16, threshold = 100): Extension {
  const params = new Float32Array([strength, 0]);
  const holds = new WeakMap<EditorView, FrameHold>();
  return fullscreenPass({
    id: 'motionBlur',
    stage: 'post',
    region: 'text',
    fragment: /* glsl */ `#version 300 es
      precision highp float;
      #include <glyphpad/frame>
      uniform sampler2D uInput;
      uniform vec2 uParams; // strength, longest blur in device px
      in vec2 vUV;
      out vec4 outColor;
      void main() {
        vec2 blur = frame.scrollDelta * frame.dpr * uParams.x;
        float len = min(length(blur), uParams.y);
        if (len > 0.0) blur = normalize(blur) * len;
        int taps = clamp(int(ceil(len * 0.5 * frame.quality)) + 1, 2, 17);
        vec2 step = blur / vec2(textureSize(uInput, 0));
        vec4 acc = vec4(0.0);
        for (int i = 0; i < 17; i++) {
          if (i >= taps) break;
          acc += texture(uInput, vUV + step * (float(i) / float(taps - 1) - 0.5));
        }
        outColor = acc / float(taps);
      }`,
    uniforms: { uParams: params },
    // The gate also owns the hold, so a frame comes after the content stops and draws it crisp.
    enabled(f: FrameInfo, view: EditorView) {
      const d = f.scrollDelta;
      const min = threshold * f.deltaTime;
      const on = !f.reducedMotion && d[0]! * d[0]! + d[1]! * d[1]! > min * min;
      const hold = holds.get(view);
      if (on && !hold) holds.set(view, view.holdFrames('motionBlur'));
      else if (!on && hold) {
        hold.release();
        holds.delete(view);
      }
      return on;
    },
    update(f, u) {
      u.uParams![1] = maxPx * f.dpr;
    },
    dispose(ctx) {
      holds.get(ctx.view)?.release();
      holds.delete(ctx.view);
    },
  });
}
```

The full version is in [`packages/motion-blur/src/index.ts`](https://github.com/mako-taco/glyphpad/blob/main/packages/motion-blur/src/index.ts).

## Full control: renderPass

For passes that need several programs, their own geometry or intermediate targets, use the `renderPass` facet directly:

```ts
import { renderPass, type PassContext, type PassIO, type PassProgram } from 'glyphpad/gpu';
import type { FrameInfo } from 'glyphpad';

let program: PassProgram;

const vignette = renderPass.of({
  id: 'vignette',
  stage: 'post',
  setup(ctx: PassContext) {
    program = ctx.program(null, /* glsl */ `#version 300 es
      precision highp float;
      uniform sampler2D uInput;
      in vec2 vUV;
      out vec4 outColor;
      void main() {
        float d = distance(vUV, vec2(0.5));
        outColor = texture(uInput, vUV) * (1.0 - smoothstep(0.4, 0.8, d) * 0.5);
      }`);
  },
  render(ctx: PassContext, _frame: FrameInfo, io: PassIO) {
    if (!program.ready) return;
    const gl = ctx.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, io.output.framebuffer);
    gl.viewport(io.viewport[0]!, io.viewport[1]!, io.viewport[2]!, io.viewport[3]!);
    gl.useProgram(program.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, io.input.texture);
    gl.uniform1i(program.uniform('uInput'), 0);
    ctx.drawFullscreen();
  },
});
```

The `PassContext` creates and tracks every resource, and frees it when the pass goes away:

- `ctx.program(vertex, fragment)` compiles asynchronously where the browser supports it; the program's `ready` flag says when it has linked, so compiling never stalls a frame. A `null` vertex shader means the full-screen triangle. Programs are cached per device by source.
- `ctx.buffer()`, `ctx.texture(desc)` and `ctx.target({ scale, format, filter })` create buffers, textures and render targets; targets resize with the canvas.
- `ctx.caps` reports `floatTargets`, `timerQuery`, `parallelCompile` and `maxTextureSize`.
- `ctx.gl` is the raw WebGL2 context. A pass may change any GL state but must draw only into `io.output`; the renderer restores its own state afterwards.

Other hooks: `enabled`, `resize(ctx, frame)`, `dispose(ctx)`, `setupDevice` / `disposeDevice` for resources shared by every editor on a [shared device](usage.md#many-editors-on-one-page), and `fallback2d`.

## Errors, budgets and fallbacks

- **Errors.** A shader that fails to compile, or a pass that throws, is disabled and reported: the view fires `passerror`, `view.passErrors` maps the pass id to the message (with GLSL errors mapped to your source lines in development builds), and the `exceptionSink` gets it. The editor keeps drawing.
- **Context loss.** Pass resources are recreated after a WebGL context restore, and `setup` runs again with `ctx.restored` set. Targets come back cleared.
- **Budget.** Passes share an allowance of 0.5 ms CPU and 2 ms GPU per frame, set with the `passBudget` facet. A pass over budget for 30 frames fires `budgetexceeded` and lowers `frame.quality`; with `autoDisable` it's turned off.
- **Canvas2D.** Without WebGL2 (or with `gpuPasses: false` in the view config), passes don't run, `view.capabilities.gpuPasses` is false, `renderpassunsupported` fires once per pass, and `fallback2d` draws instead if you gave one.
- **Stats.** `view.stats.passes` lists each pass with its state, error, CPU time and GPU memory, and the `glyphpad/stats` overlay shows them.
