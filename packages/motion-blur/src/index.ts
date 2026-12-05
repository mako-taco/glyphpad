import type { EditorView, Extension, FrameHold, FrameInfo } from 'glyphpad';
import { fullscreenPass } from 'glyphpad/gpu';

// Motion blur while scrolling (plan §7.5.7): a box blur along the scroll direction over the text
// area, as long as the content moved during the frame (FrameInfo.scrollDelta) times `strength` (a
// shutter fraction). The blur follows the frame's own motion, not the smoothed scrollVelocity: that
// average lags, so it kept blurring the eased end of a smooth scroll, and the still frames after
// it, as if the content were still moving fast. It's on only while the content moves faster than a
// quarter of `minVelocity`, and switches off on the first frame below that, so the editor is back on
// the direct-to-canvas path and the final frame is pixel-identical to an editor without the plugin.
// Allocation-free per frame; off with prefers-reduced-motion. Only the public `glyphpad` API is used.

export const MOTION_BLUR_ID = 'motionBlur';

export interface MotionBlurOptions {
  /**
   * Fraction of the frame's scroll distance the blur spans, 0–1. Default 0.6: most of the way to
   * the previous frame's position, so a fast scroll reads as motion, with line shapes still visible.
   */
  readonly strength?: number;
  /** Longest blur, CSS px. Default 32: long enough to bridge most of a fast frame's step, short enough to keep line shapes. */
  readonly maxPx?: number;
  /** Scroll speed (CSS px/s) the effect is tuned for; it's on while the content moves faster than a quarter of it. Default 400. */
  readonly minVelocity?: number;
}

/**
 * Most texture taps per pixel: 2 device px apart up to a 64 device px blur (the 32 CSS px default at
 * DPR 2), further apart beyond that; each linear fetch averages two texels.
 */
export const MAX_TAPS = 33;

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
  vec2 blur = frame.scrollDelta * frame.dpr * uParams.x;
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

/** The speed above which the pass is on, CSS px/s (this frame's scroll distance over its duration). */
export function motionBlurThreshold(options: MotionBlurOptions = {}): number {
  return (options.minVelocity ?? 400) * 0.25;
}

/** @cold */
export function motionBlur(options: MotionBlurOptions = {}): Extension {
  const strength = Math.min(1, Math.max(0, options.strength ?? 0.6));
  const maxPx = options.maxPx ?? 32;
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
      // Compared as distances, so no division: |delta| > threshold * deltaTime.
      const dx = f.scrollDelta[0]!;
      const dy = f.scrollDelta[1]!;
      const min = threshold * f.deltaTime;
      const on = strength > 0 && !f.reducedMotion && dx * dx + dy * dy > min * min;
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
