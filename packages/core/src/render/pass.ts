import type { FrameGraph } from '../gpu/graph.js';
import type { ReadonlyInt32Array } from '../mem/readonly.js';
import type { Facet } from '../state/extension.js';
import type { EditorView } from '../view/editor-view.js';
import type { GpuDevice } from './device.js';
import type { FrameData, FrameInfo } from './frame-info.js';
import type { Surface } from './surface.js';

// GPU extension point (plan §7.5): plugin render passes inside the scene and full-screen
// post-processing over it. The pass types live here; the `renderPass` facet, `fullscreenPass` and
// the frame graph that runs them are in the `glyphpad/gpu` subpath, which installs itself into the
// core when it loads, so editors without passes don't pay for the graph.

export type PassStage = 'scene:afterBackground' | 'scene:afterText' | 'scene:overlay' | 'post';

/** @pluginSurface A texture a pass reads. */
export interface PassTexture {
  readonly texture: WebGLTexture | null;
  /** Size in texels. */
  readonly width: number;
  readonly height: number;
}

/** @pluginSurface A render target. The canvas is a target with a null framebuffer. */
export interface PassTarget extends PassTexture {
  readonly framebuffer: WebGLFramebuffer | null;
}

/** @pluginSurface What a pass reads and writes this frame. Reused across passes and frames (MEM-3). */
export interface PassIO {
  /** The previous post pass's output (the scene texture for the first). Empty in scene stages. */
  readonly input: PassTexture;
  /** The untouched scene. Empty in scene stages. */
  readonly scene: PassTexture;
  /** Where to draw; it's bound, with the viewport and scissor set, before `render` runs. */
  readonly output: PassTarget;
  /** The output region: x, y (bottom-left), width, height in device px. */
  readonly viewport: ReadonlyInt32Array;
}

/** @pluginSurface A program compiled by `ctx.program`; `ready` once it has linked. */
export interface PassProgram {
  readonly program: WebGLProgram | null;
  readonly ready: boolean;
  /** Uniform location by name, looked up once and cached. */
  uniform(name: string): WebGLUniformLocation | null;
}

/** @pluginSurface */
export interface PassCaps {
  /** RGBA16F render targets (EXT_color_buffer_float). */
  readonly floatTargets: boolean;
  /** Asynchronous shader compilation (KHR_parallel_shader_compile). */
  readonly parallelCompile: boolean;
  /** GPU timer queries (EXT_disjoint_timer_query_webgl2). */
  readonly timerQuery: boolean;
  readonly maxTextureSize: number;
}

export type PassFormat = 'rgba8' | 'rgba16f' | 'r8';

/** @pluginSurface */
export interface TextureDesc {
  readonly width: number;
  readonly height: number;
  readonly format?: PassFormat;
  readonly filter?: 'linear' | 'nearest';
  readonly data?: ArrayBufferView | null;
}

/** @pluginSurface */
export interface TargetDesc {
  /** Size relative to the canvas. Default 1. */
  readonly scale?: number;
  readonly format?: PassFormat;
  readonly filter?: 'linear' | 'nearest';
}

/**
 * @pluginSurface Device-scoped resources of one pass id (§7.6.6): created once per Device in
 * `setupDevice`, shared by every view on it, and deleted when the last view stops using the pass.
 */
export interface DeviceContext {
  readonly gl: WebGL2RenderingContext;
  readonly caps: PassCaps;
  /** True while `setupDevice` runs again after a context restore. */
  readonly restored: boolean;
  program(vs: string | null, fs: string): PassProgram;
  buffer(): WebGLBuffer;
  texture(desc: TextureDesc): PassTexture;
}

/**
 * @pluginSurface Owns and tracks every GPU resource of one pass on one view; they're deleted when the
 * pass leaves the configuration or the view is destroyed, and re-created by `setup` after a context
 * restore.
 */
export interface PassContext {
  readonly id: string;
  readonly gl: WebGL2RenderingContext;
  readonly caps: PassCaps;
  readonly view: EditorView;
  /** The pass's Device-scoped resources (what `setupDevice` created). */
  readonly device: DeviceContext;
  /** True while `setup` runs again after a context restore: targets start cleared. */
  readonly restored: boolean;
  /**
   * Compiles a program; `vs` null is the full-screen triangle with `out vec2 vUV`. Sources may
   * `#include <glyphpad/frame>`. With KHR_parallel_shader_compile the pass stays off until it links.
   * Identical sources share one program per Device (§7.6.6).
   */
  program(vs: string | null, fs: string): PassProgram;
  buffer(): WebGLBuffer;
  texture(desc: TextureDesc): PassTexture;
  /** A target sized relative to the canvas and resized with it. Its contents persist between frames. */
  target(desc?: TargetDesc): PassTarget;
  /** Same as `target`; named for feedback effects that read last frame's contents. */
  persistentTarget(desc?: TargetDesc): PassTarget;
  /** Draws the full-screen triangle (3 vertices, no attributes). */
  drawFullscreen(): void;
}

export interface RenderPassSpec {
  readonly id: string;
  readonly stage: PassStage;
  /** Within the stage, ascending; ties keep registration order. Default 0. */
  readonly order?: number;
  /** 'text' (text area and padding) or 'all'. Outside the region the input passes through. Default 'all'. */
  readonly region?: 'text' | 'all';
  /** Post only: scrollbars are drawn into the scene and processed too. Default false. */
  readonly includeChrome?: boolean;
  /** Once per Device before the first `setup` on it, and again after a context restore (§7.6.6). */
  setupDevice?(dctx: DeviceContext): void;
  /** Extra cleanup when the last view on the Device stops using the pass. */
  disposeDevice?(dctx: DeviceContext): void;
  /** Runs the first time the pass is enabled, and again after a context restore. */
  setup?(ctx: PassContext): void;
  /** Cheap per-frame gate, called in stage 7. Default: always on. */
  enabled?(frame: FrameInfo, view: EditorView): boolean;
  render(ctx: PassContext, frame: FrameInfo, io: PassIO): void;
  /** The canvas size or DPR changed (ctx targets are resized already). */
  resize?(ctx: PassContext, frame: FrameInfo): void;
  /** Extra cleanup; ctx resources are freed automatically. */
  dispose?(ctx: PassContext): void;
  /** Without GPU passes (§7.5.6): a cheap approximation drawn on a 2D overlay in device px, cleared each frame. */
  fallback2d?(ctx2d: CanvasRenderingContext2D, frame: FrameInfo): void;
  /** Turn the pass off once it stays over its budget; overrides `passBudget`'s `autoDisable`. */
  readonly autoDisable?: boolean;
}

/** Per-pass allowance per frame (§7.5.6). */
export interface PassBudget {
  /** CPU ms of `enabled` and `render`. Default 0.5. */
  readonly cpuMs?: number;
  /** GPU ms, where timer queries exist. Default 2. */
  readonly gpuMs?: number;
  /** Turn a pass off after it stays over budget. Default false. */
  readonly autoDisable?: boolean;
}

export const STAGE_SCENE_BG = 0;
export const STAGE_SCENE_TEXT = 1;
export const STAGE_SCENE_OVERLAY = 2;
export const STAGE_POST = 3;

/** What `glyphpad/gpu` installs: its `renderPass` facet and the frame graph constructor. */
export interface FrameGraphModule {
  readonly facet: Facet<RenderPassSpec>;
  create(device: GpuDevice, surface: Surface, view: EditorView, frame: FrameData): FrameGraph;
}

let installed: FrameGraphModule | null = null;

/** @cold Called once by `glyphpad/gpu` when it loads; not for application code. */
export function installFrameGraph(module: FrameGraphModule): void {
  installed = module;
}

/** The installed frame graph module, or null when `glyphpad/gpu` isn't loaded. */
export function frameGraphModule(): FrameGraphModule | null {
  return installed;
}
