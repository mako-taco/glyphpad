// glyphpad/overlay (plan §7.6.3): the shared Device's 'overlay' presentation. One fixed,
// full-viewport, `pointer-events: none` canvas over the page draws every editor at its rectangle,
// so nothing is copied, at the price of tracking where editors are. It suits fixed-layout app
// shells; on pages that scroll, 'copy' (the default `GpuDevice`) is correct and cheaper to live with:
// - page scroll and resize re-measure every editor and redraw them all (on the next frames, under
//   the device budget);
// - `overflow` clipping, transforms and DOM stacked above an editor are not followed;
// - plugin GPU passes don't run (their `fallback2d` doesn't either); a context loss blanks every
//   editor until restore.

import { GpuDevice, type GpuDeviceOptions, type Surface } from './index.js';

const ATTRS: WebGLContextAttributes = {
  alpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: true,
  // Only dirty editors draw in a frame; the others keep their pixels.
  preserveDrawingBuffer: true,
};

export class OverlayDevice extends GpuDevice {
  readonly overlay = true;
  declare readonly canvas: HTMLCanvasElement;
  /** Device-px [left, top, width, height] of each Surface, measured on layout changes. */
  private readonly _boxes = new Map<Surface, Int32Array>();
  private _stale = true;
  private readonly _onLayout = (): void => {
    this._stale = true;
    for (const s of this.surfaces) s.onInvalidate?.();
  };

  private constructor(canvas: HTMLCanvasElement, options: GpuDeviceOptions) {
    super(canvas, true, options, ATTRS);
    addEventListener('scroll', this._onLayout, { capture: true, passive: true });
    addEventListener('resize', this._onLayout);
  }

  /** @cold A shared Device with overlay presentation; its canvas is appended to `document.body`. */
  static override create(options: GpuDeviceOptions = {}): OverlayDevice {
    const c = document.createElement('canvas');
    c.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483000';
    document.body.appendChild(c);
    return new OverlayDevice(c, options);
  }

  /** One page-wide canvas: no `maxSurfacesPerDevice` sharding. */
  override _room(): OverlayDevice {
    return this;
  }

  /** @hot */
  protected override _place(surface: Surface): number {
    let r = this._boxes.get(surface);
    if (this._stale || r === undefined || r[2] !== surface.width || r[3] !== surface.height) r = this._layout(surface);
    this._x0 = r[0]!;
    return this.canvas.height - r[1]! - r[3]!;
  }

  /** @cold Sizes the canvas to the viewport, clears it, and re-measures every Surface. */
  private _layout(surface: Surface): Int32Array {
    const c = this.canvas;
    const dpr = globalThis.devicePixelRatio || 1;
    const w = Math.round(innerWidth * dpr);
    const h = Math.round(innerHeight * dpr);
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const gl = this.gl;
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    for (const s of this.surfaces) {
      const b = s.canvas.getBoundingClientRect();
      this._boxes.set(s, Int32Array.of(Math.round(b.left * dpr), Math.round(b.top * dpr), s.width, s.height));
      if (s !== surface) s.onInvalidate?.();
    }
    this._stale = false;
    return this._boxes.get(surface) ?? Int32Array.of(0, 0, surface.width, surface.height);
  }

  /** @cold */
  override _detach(surface: Surface): void {
    this._boxes.delete(surface);
    this._onLayout();
    super._detach(surface);
  }

  /** @cold */
  override destroy(): void {
    removeEventListener('scroll', this._onLayout, { capture: true });
    removeEventListener('resize', this._onLayout);
    this.canvas.remove();
    super.destroy();
  }
}

