import type { ReadonlyFloat32Array } from '../mem/readonly.js';

// FrameInfo (plan §7.5.3): one instance per view, filled in stage 0 and stage 7 and read by GPU
// passes. Its storage is the std140 layout of the `GlyphpadFrame` uniform block, so the whole block
// is one 144-byte upload per frame while a pass is enabled. Vector fields are views of that storage.

/**
 * @pluginSurface Per-frame values for GPU passes. Borrowed: valid during the call that receives it.
 * Positions are device px unless noted; scroll values are CSS px.
 */
export interface FrameInfo {
  /** Seconds since the view's first frame with passes (frame clock: rAF or the test clock). */
  readonly time: number;
  /** Seconds since the previous frame of this view, capped at 0.1. */
  readonly deltaTime: number;
  readonly frameIndex: number;
  /** Canvas size, CSS px. */
  readonly viewport: ReadonlyFloat32Array;
  /** Canvas backing-store size, device px. */
  readonly viewportDevice: ReadonlyFloat32Array;
  readonly dpr: number;
  /** Text area x, y, width, height in device px, top-left origin. */
  readonly textRect: ReadonlyFloat32Array;
  /** Scroll offset, CSS px. Rounded to float32 (exact below 2^24 px). */
  readonly scroll: ReadonlyFloat32Array;
  /** Scroll change since the previous frame, CSS px. */
  readonly scrollDelta: ReadonlyFloat32Array;
  /** Smoothed scroll velocity in CSS px/s; decays to 0 within ~0.3 s once scrolling stops. */
  readonly scrollVelocity: ReadonlyFloat32Array;
  /** Cell width and line height, device px. */
  readonly cellSize: ReadonlyFloat32Array;
  readonly lineHeight: number;
  /** Top-left of the main caret's cell in device px, y down from the canvas top; outside `textRect` when scrolled away. */
  readonly mainCursor: ReadonlyFloat32Array;
  /** Bottom-left of this Surface's region in the render target, device px (non-zero on shared Devices). */
  readonly surfaceOrigin: ReadonlyFloat32Array;
  readonly focused: boolean;
  readonly reducedMotion: boolean;
  /** Quality hint in [0.25, 1]; lowered while passes exceed their CPU budget. */
  readonly quality: number;
  /** Theme colors as 0–1 RGBA, in the theme's (sRGB) encoding. */
  readonly themeBackground: ReadonlyFloat32Array;
  readonly themeForeground: ReadonlyFloat32Array;
}

/** Float offsets in the std140 block (see FRAME_GLSL). */
const BG = 0;
const FG = 4;
const TEXT_RECT = 8;
const VIEWPORT = 12;
const VIEWPORT_DEVICE = 14;
const SCROLL = 16;
const SCROLL_DELTA = 18;
const SCROLL_VELOCITY = 20;
const CELL = 22;
const CURSOR = 24;
const ORIGIN = 26;
const TIME = 28;
const DELTA = 29;
const INDEX = 30;
const DPR = 31;
const LINE_H = 32;
const FOCUSED = 33;
const REDUCED = 34;
const QUALITY = 35;
export const FRAME_FLOATS = 36;

/** The `GlyphpadFrame` block, inserted by `#include <glyphpad/frame>` (binding point 0). */
export const FRAME_GLSL = `layout(std140) uniform GlyphpadFrame {
  vec4 themeBackground;
  vec4 themeForeground;
  vec4 textRect;
  vec2 viewport;
  vec2 viewportDevice;
  vec2 scroll;
  vec2 scrollDelta;
  vec2 scrollVelocity;
  vec2 cellSize;
  vec2 mainCursor;
  vec2 surfaceOrigin;
  float time;
  float deltaTime;
  float frameIndex;
  float dpr;
  float lineHeight;
  float focused;
  float reducedMotion;
  float quality;
} frame;
`;

/** The writable side of FrameInfo, owned by the view. */
export class FrameData implements FrameInfo {
  readonly data = new Float32Array(FRAME_FLOATS);
  readonly viewport = this.data.subarray(VIEWPORT, VIEWPORT + 2);
  readonly viewportDevice = this.data.subarray(VIEWPORT_DEVICE, VIEWPORT_DEVICE + 2);
  readonly textRect = this.data.subarray(TEXT_RECT, TEXT_RECT + 4);
  readonly scroll = this.data.subarray(SCROLL, SCROLL + 2);
  readonly scrollDelta = this.data.subarray(SCROLL_DELTA, SCROLL_DELTA + 2);
  readonly scrollVelocity = this.data.subarray(SCROLL_VELOCITY, SCROLL_VELOCITY + 2);
  readonly cellSize = this.data.subarray(CELL, CELL + 2);
  readonly mainCursor = this.data.subarray(CURSOR, CURSOR + 2);
  readonly surfaceOrigin = this.data.subarray(ORIGIN, ORIGIN + 2);
  readonly themeBackground = this.data.subarray(BG, BG + 4);
  readonly themeForeground = this.data.subarray(FG, FG + 4);
  time = 0;
  deltaTime = 0;
  frameIndex = 0;
  dpr = 1;
  lineHeight = 1;
  focused = false;
  reducedMotion = false;
  quality = 1;

  constructor() {
    this.mainCursor[0] = this.mainCursor[1] = -1;
  }

  /** Copies the scalar fields into the block before it's uploaded. */
  pack(): void {
    const d = this.data;
    d[TIME] = this.time;
    d[DELTA] = this.deltaTime;
    d[INDEX] = this.frameIndex;
    d[DPR] = this.dpr;
    d[LINE_H] = this.lineHeight;
    d[FOCUSED] = this.focused ? 1 : 0;
    d[REDUCED] = this.reducedMotion ? 1 : 0;
    d[QUALITY] = this.quality;
  }

  /** Sets a theme color from 0xRRGGBBAA. */
  setColor(offset: number, rgba: number): void {
    const d = this.data;
    d[offset] = ((rgba >>> 24) & 255) / 255;
    d[offset + 1] = ((rgba >>> 16) & 255) / 255;
    d[offset + 2] = ((rgba >>> 8) & 255) / 255;
    d[offset + 3] = (rgba & 255) / 255;
  }
}

export const FRAME_BG = BG;
export const FRAME_FG = FG;
