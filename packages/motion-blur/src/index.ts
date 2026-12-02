import type { EditorView, Extension, FrameHold, FrameInfo } from 'glyphpad';
import { fullscreenPass } from 'glyphpad/gpu';

// Motion blur while scrolling (plan §7.5.7): a box blur along the scroll direction over the text
// area, as long as the content moved during the frame times `strength` (a shutter fraction). It's
// on only while scrolling faster than a quarter of `minVelocity`, holds frames while the velocity
// decays so the blur fades out, and then switches off, so the editor is back on the direct-to-canvas
// path and the final frame is pixel-identical to an editor without the plugin. Allocation-free per
// frame; off with prefers-reduced-motion. Only the public `glyphpad` API is used.

export const MOTION_BLUR_ID = 'motionBlur';

export interface MotionBlurOptions {
  /** Fraction of the frame's scroll distance the blur spans, 0–1. Default 0.5. */
  readonly strength?: number;
  /** Longest blur, CSS px. Default 16. */
  readonly maxPx?: number;
  /** Scroll speed (CSS px/s) the effect is tuned for; it switches on above a quarter of it. Default 400. */
  readonly minVelocity?: number;
}

/** Most texture taps per pixel; taps are at most 2 device px apart and each linear fetch averages two texels. */
export const MAX_TAPS = 17;

const FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
#include <glyphpad/frame>
uniform sampler2D uInput;
uniform vec2 uParams; // strength, longest blur in device px
in vec2 vUV;
out vec4 outColor;
const int MAX_TAPS = ${MAX_TAPS};
void main() {
  // Device px the content moved this frame, times the shutter fraction.
  vec2 blur = frame.scrollVelocity * frame.deltaTime * frame.dpr * uParams.x;
  float len = length(blur);
  if (len > uParams.y) blur *= uParams.y / len;
  len = min(len, uParams.y);
  int taps = clamp(int(ceil(len * 0.5 * frame.quality)) + 1, 2, MAX_TAPS);
  vec2 size = vec2(textureSize(uInput, 0));
  vec2 step = blur / size;
  // Taps are up to 2 texels apart; half a texel off-centre, each linear fetch averages two texels,
  // so the taps cover the whole span instead of sampling every other row.
  vec2 half_ = len > 0.0 ? 0.5 * (blur / len) / size : vec2(0.0);
  vec4 acc = vec4(0.0);
  for (int i = 0; i < MAX_TAPS; i++) {
    if (i >= taps) break;
    acc += texture(uInput, vUV + half_ + step * (float(i) / float(taps - 1) - 0.5));
  }
  outColor = acc / float(taps);
}
`;

/** The speed above which the pass is on, CSS px/s. */
export function motionBlurThreshold(options: MotionBlurOptions = {}): number {
  return (options.minVelocity ?? 400) * 0.25;
}

/** @cold */
export function motionBlur(options: MotionBlurOptions = {}): Extension {
  const strength = Math.min(1, Math.max(0, options.strength ?? 0.5));
  const maxPx = options.maxPx ?? 16;
  const threshold = motionBlurThreshold(options);
  const params = new Float32Array(2);
  params[0] = strength;
  // One extension can serve several editors: one hold per view.
  const holds = new WeakMap<EditorView, FrameHold>();
  return fullscreenPass({
    id: MOTION_BLUR_ID,
    stage: 'post',
    region: 'text',
    fragment: FRAGMENT,
    uniforms: { uParams: params },
    // The gate also owns the hold: once it returns false, `update` no longer runs, so a hold
    // released there would never be released.
    enabled(f: FrameInfo, view: EditorView): boolean {
      const vx = f.scrollVelocity[0]!;
      const vy = f.scrollVelocity[1]!;
      const on = strength > 0 && !f.reducedMotion && vx * vx + vy * vy > threshold * threshold;
      const hold = holds.get(view);
      if (on && hold === undefined) holds.set(view, view.holdFrames(MOTION_BLUR_ID));
      else if (!on && hold !== undefined) {
        hold.release();
        holds.delete(view);
      }
      return on;
    },
    update(f, u) {
      u.uParams[1] = maxPx * f.dpr;
    },
    // Removed or failed while blurring: nothing calls the gate again, so let the editor go idle.
    dispose(ctx) {
      holds.get(ctx.view)?.release();
      holds.delete(ctx.view);
    },
  });
}
