import { type EditorView, type Extension, Facet, type FrameInfo, type PassBudget, type PassContext, type PassProgram, type PassStage, type RenderPassSpec } from '../index.js';

/** Plugin render passes (plan §7.5.2). `renderPass.of(spec)` is an extension. */
export const renderPass: Facet<RenderPassSpec> = Facet.define<RenderPassSpec>({ name: 'renderPass' });

/** The pass allowance (§7.5.6); the highest-precedence value of each field wins. */
export const passBudget: Facet<PassBudget, Required<PassBudget>> = Facet.define<PassBudget, Required<PassBudget>>({
  name: 'passBudget',
  combine: (values) => ({
    cpuMs: values.find((v) => v.cpuMs !== undefined)?.cpuMs ?? 0.5,
    gpuMs: values.find((v) => v.gpuMs !== undefined)?.gpuMs ?? 2,
    autoDisable: values.find((v) => v.autoDisable !== undefined)?.autoDisable ?? false,
  }),
});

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
  /** Without GPU passes: a cheap approximation on a 2D overlay (see RenderPassSpec). */
  fallback2d?(ctx2d: CanvasRenderingContext2D, frame: FrameInfo): void;
  readonly autoDisable?: boolean;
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
    ...spec,
    stage: spec.stage ?? 'post',
    order: spec.order ?? 0,
    region: spec.region ?? 'all',
    includeChrome: spec.includeChrome ?? false,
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
