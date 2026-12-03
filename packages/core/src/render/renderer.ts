// What the core knows of a renderer (plan §7.4, §7.6.1): a Device that renders Surfaces. GpuDevice
// (WebGL2) is in the core; the Canvas2D fallback is in glyphpad/canvas2d and reaches a view through
// the `canvas2dRenderer` facet, so pages that never need it don't load it.

import { Facet } from '../state/extension.js';
import type { FrameBudgetGroup } from '../frame/scheduler.js';
import type { AtlasFont, GlyphAtlas } from './atlas.js';
import type { GpuDeviceOptions } from './device.js';
import type { Surface } from './surface.js';

export interface RenderDevice extends FrameBudgetGroup {
  /** 'webgl2' (GpuDevice) or 'canvas2d' (glyphpad/canvas2d). */
  readonly kind: 'webgl2' | 'canvas2d';
  /** The WebGL2 context, or null for the Canvas2D renderer. */
  readonly gl: WebGL2RenderingContext | null;
  /** Overlay presentation (§7.6.3): Surfaces draw into one page-wide canvas, not their own. */
  readonly overlay?: boolean;
  /** The context is lost (WebGL only); Surfaces keep their model and input. */
  readonly lost: boolean;
  /** Device frame counter. */
  frame: number;
  readonly surfaces: Surface[];
  readonly stats: { contextLosses: number; restores: number; programSwitches: number; drawCalls: number };
  readonly surfaceCount: number;
  acquireAtlas(font: AtlasFont): GlyphAtlas;
  releaseAtlas(atlas: GlyphAtlas): void;
  /** This Device, or one with the same options that has room for another Surface (§7.6.4). */
  _room(): RenderDevice;
  _attach(surface: Surface): void;
  _detach(surface: Surface): void;
  /** Renders one Surface (frame stage 7). */
  render(surface: Surface): void;
  _invalidateState(): void;
  destroy(): void;
}

/** Makes the private Canvas2D Device of a view. */
export type Canvas2DFactory = (options: GpuDeviceOptions) => RenderDevice;

/**
 * The Canvas2D renderer, provided by `canvas2d()` from glyphpad/canvas2d (and `basicSetup`). A view
 * whose initial state has it falls back to Canvas2D when WebGL2 is unavailable.
 */
export const canvas2dRenderer = Facet.define<Canvas2DFactory, Canvas2DFactory | null>({
  name: 'canvas2dRenderer',
  combine: (values) => values[0] ?? null,
});
