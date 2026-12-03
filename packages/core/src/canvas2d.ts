// glyphpad/canvas2d (plan §7.4): the Canvas2D renderer, for pages without WebGL2. `canvas2d()` in a
// view's initial state (basicSetup includes it) lets the view fall back to it by itself; shared
// pages use `createDevice`, which picks WebGL2 when it works.

import { Canvas2DDevice, type Canvas2DDeviceOptions } from './render/device2d.js';
import { canvas2dRenderer, type Extension, GpuDevice, type GpuDeviceOptions, type RenderDevice } from './index.js';

export { Canvas2DDevice, type Canvas2DDeviceOptions };

const factory = (options: GpuDeviceOptions): RenderDevice => Canvas2DDevice.create({ ...options, shared: !!options.shared });

/** The Canvas2D fallback for a view whose browser has no WebGL2 (or with `renderer: 'canvas2d'`). */
export function canvas2d(): Extension {
  return canvas2dRenderer.of(factory);
}

export interface CreateDeviceOptions extends GpuDeviceOptions {
  /** 'auto' (default) uses WebGL2 and falls back to Canvas2D when it is unavailable. */
  renderer?: 'auto' | 'webgl2' | 'canvas2d';
}

/**
 * @cold A shared Device for many editors (plan §7.6.2) with the Canvas2D fallback: a `GpuDevice`
 * where WebGL2 works, otherwise a `Canvas2DDevice`. (`GpuDevice.create` throws instead.)
 */
export function createDevice(options: CreateDeviceOptions = {}): RenderDevice {
  const renderer = options.renderer ?? 'auto';
  if (renderer === 'canvas2d') return Canvas2DDevice.create(options);
  if (renderer === 'webgl2') return GpuDevice.create(options);
  try {
    return GpuDevice.create(options);
  } catch {
    return Canvas2DDevice.create(options);
  }
}
