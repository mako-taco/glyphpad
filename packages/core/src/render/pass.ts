import type { ReadonlyInt32Array } from '../mem/readonly.js';
import { type Extension, Facet } from '../state/extension.js';
import type { EditorView } from '../view/editor-view.js';
import type { FrameInfo } from './frame-info.js';

// GPU extension point (plan §7.5): plugin render passes inside the scene and full-screen
// post-processing over it. Passes are contributed through the `renderPass` facet, so a Compartment
// turns them on and off; the frame graph (graph.ts) runs them.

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
 * @pluginSurface Owns and tracks every GPU resource of one pass on one view; they're deleted when the
 * pass leaves the configuration or the view is destroyed, and re-created by `setup` after a context
 * restore.
 */
export interface PassContext {
  readonly id: string;
  readonly gl: WebGL2RenderingContext;
  readonly caps: PassCaps;
  readonly view: EditorView;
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
  /** Runs the first time the pass is enabled, and again after a context restore. */
  setup?(ctx: PassContext): void;
  /** Cheap per-frame gate, called in stage 7. Default: always on. */
  enabled?(frame: FrameInfo, view: EditorView): boolean;
  render(ctx: PassContext, frame: FrameInfo, io: PassIO): void;
  /** The canvas size or DPR changed (ctx targets are resized already). */
  resize?(ctx: PassContext, frame: FrameInfo): void;
  /** Extra cleanup; ctx resources are freed automatically. */
  dispose?(ctx: PassContext): void;
}

/** Plugin render passes (plan §7.5.2). `renderPass.of(spec)` is an extension. */
export const renderPass: Facet<RenderPassSpec> = Facet.define<RenderPassSpec>({ name: 'renderPass' });

export type PassUniforms = Readonly<Record<string, Float32Array | Int32Array>>;

export interface FullscreenPassSpec<U extends PassUniforms> {
  readonly id: string;
  readonly stage?: PassStage;
  readonly order?: number;
  readonly region?: 'text' | 'all';
  readonly includeChrome?: boolean;
  /**
   * Fragment shader. `uInput` (texture unit 0), `uScene` (unit 1) and `in vec2 vUV` are provided by
   * the vertex stage and the helper; `#include <glyphpad/frame>` adds the FrameInfo block.
   */
  readonly fragment: string;
  /** Preallocated uniform values, uploaded after `update` each frame (1–4 components, or arrays of floats). */
  readonly uniforms?: U;
  enabled?(frame: FrameInfo, view: EditorView): boolean;
  update?(frame: FrameInfo, uniforms: U, view: EditorView): void;
  /** The pass left the configuration, failed, or the view was destroyed. */
  dispose?(ctx: PassContext): void;
}

const KIND_F = 0;
const KIND_I = 1;

/** @cold Per-context state of a full-screen pass. */
class FullscreenState {
  program: PassProgram | null = null;
  readonly locations: (WebGLUniformLocation | null)[] = [];
  bound = false;
}

/** @cold A post pass that runs one fragment shader over the output (plan §7.5.2). */
export function fullscreenPass<U extends PassUniforms>(spec: FullscreenPassSpec<U>): Extension {
  const uniforms = (spec.uniforms ?? {}) as U;
  const names = Object.keys(uniforms);
  const values: (Float32Array | Int32Array)[] = names.map((n) => uniforms[n]!);
  const kinds = values.map((v) => (v instanceof Int32Array ? KIND_I : KIND_F));
  const states = new Map<PassContext, FullscreenState>();
  const update = spec.update;
  return renderPass.of({
    id: spec.id,
    stage: spec.stage ?? 'post',
    order: spec.order ?? 0,
    region: spec.region ?? 'all',
    includeChrome: spec.includeChrome ?? false,
    enabled: spec.enabled,
    setup(ctx) {
      const s = new FullscreenState();
      s.program = ctx.program(null, spec.fragment);
      states.set(ctx, s);
    },
    render(ctx, frame, io) {
      const s = states.get(ctx);
      if (s === undefined || s.program === null || s.program.program === null) return;
      const gl = ctx.gl;
      const p = s.program;
      gl.useProgram(p.program);
      if (!s.bound) bindUniforms(gl, p, s, names);
      if (update !== undefined) update(frame, uniforms, ctx.view);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, io.input.texture);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, io.scene.texture);
      for (let i = 0; i < values.length; i++) setUniform(gl, s.locations[i]!, values[i]!, kinds[i]!);
      ctx.drawFullscreen();
    },
    dispose(ctx) {
      states.delete(ctx);
      spec.dispose?.(ctx);
    },
  });
}

/** @cold Resolves locations and sampler units once the program has linked. */
function bindUniforms(gl: WebGL2RenderingContext, p: PassProgram, s: FullscreenState, names: readonly string[]): void {
  gl.uniform1i(p.uniform('uInput'), 0);
  gl.uniform1i(p.uniform('uScene'), 1);
  s.locations.length = 0;
  for (const n of names) s.locations.push(p.uniform(n));
  s.bound = true;
}

/** @hot */
function setUniform(gl: WebGL2RenderingContext, loc: WebGLUniformLocation | null, v: Float32Array | Int32Array, kind: number): void {
  if (loc === null) return;
  if (kind === KIND_I) {
    const a = v as Int32Array;
    if (a.length === 1) gl.uniform1iv(loc, a);
    else if (a.length === 2) gl.uniform2iv(loc, a);
    else if (a.length === 3) gl.uniform3iv(loc, a);
    else if (a.length === 4) gl.uniform4iv(loc, a);
    else gl.uniform1iv(loc, a);
    return;
  }
  const a = v as Float32Array;
  if (a.length === 1) gl.uniform1fv(loc, a);
  else if (a.length === 2) gl.uniform2fv(loc, a);
  else if (a.length === 3) gl.uniform3fv(loc, a);
  else if (a.length === 4) gl.uniform4fv(loc, a);
  else gl.uniform1fv(loc, a);
}
