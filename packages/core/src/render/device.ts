import { C_DRAW_CALLS, C_PROGRAM_SWITCHES } from '../frame/stats.js';
import { type AtlasFont, GlyphAtlas } from './atlas.js';
import type { FrameGraph, SharedProgram } from '../gpu/graph.js';
import { type PassCaps, STAGE_SCENE_BG, STAGE_SCENE_OVERLAY, STAGE_SCENE_TEXT } from './pass.js';
import { GLYPH_FS, GLYPH_VS, RECT_FS, RECT_VS } from './shaders.js';
import type { RenderDevice } from './renderer.js';
import type { Surface } from './surface.js';

// GpuDevice (plan §7.6): the WebGL2 context, programs, glyph atlases and context-loss handling.
// Renderer code is `device.render(surface)`; a Surface is everything one editor owns. The default
// is a private Device whose canvas is the Surface's canvas. A shared Device (opt-in) renders every
// Surface into one hidden canvas and copies each result into that editor's own 2D canvas in the
// same task ('copy' presentation, §7.6.3), under a device CPU budget per frame.

export interface GpuDeviceOptions {
  /** One Device for many editors (opt-in). Defaults to false. */
  shared?: boolean;
  /** Shared-mode presentation (§7.6.3): 'copy' here; 'overlay' is `OverlayDevice` from glyphpad/overlay. */
  presentation?: 'copy';
  /** CPU budget per frame across this Device's Surfaces, in shared mode. Default 6 ms. */
  budgetMs?: number;
  /** Glyph atlas page cap (default 4 private, 8 shared). */
  maxAtlasPages?: number;
  /**
   * Surfaces per shared Device (default 64, §7.6.4). A view given a full Device moves to another
   * one made with the same options, so one context loss reaches at most this many editors.
   */
  maxSurfacesPerDevice?: number;
  /** `create` returns the live Device of this group in the page, so groups shard a page's editors. */
  group?: string;
  /** Wraps the context, e.g. with the GL spy of the benchmark hooks. */
  wrapContext?: (gl: WebGL2RenderingContext) => WebGL2RenderingContext;
}

const CONTEXT_ATTRS: WebGLContextAttributes = {
  alpha: false,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
};

interface GlyphProgram {
  program: WebGLProgram;
  uView: WebGLUniformLocation | null;
  uTop: WebGLUniformLocation | null;
  uFrac: WebGLUniformLocation | null;
  uOrigin: WebGLUniformLocation | null;
  uCell: WebGLUniformLocation | null;
  uGutter: WebGLUniformLocation | null;
  uPad: WebGLUniformLocation | null;
  uGamma: WebGLUniformLocation | null;
}

interface RectProgram {
  program: WebGLProgram;
  uView: WebGLUniformLocation | null;
}

/** @cold */
function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const program = gl.createProgram();
  for (const [type, src] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ] as const) {
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      throw new Error(`shader compile failed: ${gl.getShaderInfoLog(sh)}`);
    }
    gl.attachShader(program, sh);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
}

const groups = new Map<string, GpuDevice>();

export class GpuDevice implements RenderDevice {
  /** Which renderer this Device is (`Canvas2DDevice` is `'canvas2d'`). */
  readonly kind = 'webgl2' as const;
  readonly shared: boolean;
  budgetMs: number;
  _spent = 0;
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  gl: WebGL2RenderingContext;
  /** The context is lost; Surfaces keep their model and input, rendering resumes on restore. */
  lost = false;
  /**
   * Three losses within a minute (§7.6.4): the Device gives up on WebGL, and views with the
   * Canvas2D renderer (glyphpad/canvas2d) move to `fallback`, one per Device.
   */
  failed = false;
  fallback: RenderDevice | null = null;
  private readonly _lossTimes = new Float64Array(3).fill(-Infinity);
  /** Device frame counter (one per rendered frame). */
  frame = 0;
  readonly surfaces: Surface[] = [];
  readonly stats = { contextLosses: 0, restores: 0, programSwitches: 0, drawCalls: 0 };
  readonly maxAtlasPages: number;
  /** Extensions plugin passes can use (§7.5.2). */
  passCaps: PassCaps = { floatTargets: false, parallelCompile: false, timerQuery: false, maxTextureSize: 0 };
  /** Pass programs by source, shared by every Surface (§7.6.6). */
  readonly _programs = new Map<string, SharedProgram>();
  private readonly _atlases = new Map<string, GlyphAtlas>();
  private _glyph!: GlyphProgram;
  private _rect!: RectProgram;
  _destroyed = false;
  private readonly _options: GpuDeviceOptions;
  /** The Device that takes Surfaces past `maxSurfacesPerDevice`. */
  private _next: GpuDevice | null = null;
  /** Program bound by the last draw; re-applied at every Surface boundary (§7.6.4). */
  private _current: WebGLProgram | null = null;
  private readonly _uniforms = new Float32Array(4);
  private readonly _wrap: ((gl: WebGL2RenderingContext) => WebGL2RenderingContext) | null;

  /** Horizontal offset of the Surface being drawn in the Device's canvas (overlay presentation). */
  protected _x0 = 0;

  protected constructor(canvas: HTMLCanvasElement | OffscreenCanvas, shared: boolean, options: GpuDeviceOptions, attrs = CONTEXT_ATTRS) {
    this.canvas = canvas;
    this.shared = shared;
    this.budgetMs = options.budgetMs ?? 6;
    this.maxAtlasPages = options.maxAtlasPages ?? (shared ? 8 : 4);
    this._wrap = options.wrapContext ?? null;
    this._options = options;
    const gl = canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = this._wrap ? this._wrap(gl) : gl;
    this._init();
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this._onLost();
    });
    canvas.addEventListener('webglcontextrestored', () => this._onRestored());
  }

  /** @cold A shared Device for many editors (plan §7.6.2). Refcounted: destroyed after its last Surface. */
  static create(options: GpuDeviceOptions = {}): GpuDevice {
    const g = options.group;
    const live = g === undefined ? undefined : groups.get(g);
    if (live && !live._destroyed) return live;
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
    const d = new GpuDevice(canvas, options.shared ?? true, { ...options, group: undefined });
    if (g !== undefined) groups.set(g, d);
    return d;
  }

  /** @cold This Device, or the next one when this one has `maxSurfacesPerDevice` Surfaces. */
  _room(): GpuDevice {
    if (!this.shared || this.surfaces.length < (this._options.maxSurfacesPerDevice ?? 64)) return this;
    if (this._next === null || this._next._destroyed) this._next = GpuDevice.create(this._options);
    return this._next._room();
  }

  /** @cold The private Device of one editor: its canvas is the Surface's canvas. */
  static _private(canvas: HTMLCanvasElement, options: GpuDeviceOptions = {}): GpuDevice {
    return new GpuDevice(canvas, false, options);
  }

  get surfaceCount(): number {
    return this.surfaces.length;
  }

  /** @cold */
  private _init(): void {
    const gl = this.gl;
    const g = compile(gl, GLYPH_VS, GLYPH_FS);
    this._glyph = {
      program: g,
      uView: gl.getUniformLocation(g, 'uView'),
      uTop: gl.getUniformLocation(g, 'uTop'),
      uFrac: gl.getUniformLocation(g, 'uFrac'),
      uOrigin: gl.getUniformLocation(g, 'uOrigin'),
      uCell: gl.getUniformLocation(g, 'uCell'),
      uGutter: gl.getUniformLocation(g, 'uGutter'),
      uPad: gl.getUniformLocation(g, 'uPad'),
      uGamma: gl.getUniformLocation(g, 'uGamma'),
    };
    gl.useProgram(g);
    gl.uniform1i(gl.getUniformLocation(g, 'uMono'), 0);
    gl.uniform1i(gl.getUniformLocation(g, 'uColor'), 1);
    gl.uniform1i(gl.getUniformLocation(g, 'uGlyphs'), 2);
    gl.uniform1i(gl.getUniformLocation(g, 'uRows'), 3);
    const r = compile(gl, RECT_VS, RECT_FS);
    this._rect = { program: r, uView: gl.getUniformLocation(r, 'uView') };
    this._current = null;
    for (const atlas of this._atlases.values()) atlas.attach(gl);
    this.passCaps = {
      floatTargets: gl.getExtension('EXT_color_buffer_float') !== null,
      parallelCompile: gl.getExtension('KHR_parallel_shader_compile') !== null,
      timerQuery: gl.getExtension('EXT_disjoint_timer_query_webgl2') !== null,
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    };
  }

  /** @cold The shared atlas for a font configuration (plan §7.6.5), refcounted by Surface. */
  acquireAtlas(font: AtlasFont): GlyphAtlas {
    const key = `${font.family}|${font.sizePx}|${font.cellW}x${font.lineH}|${font.baseline}`;
    let atlas = this._atlases.get(key);
    if (!atlas) {
      atlas = new GlyphAtlas(key, font, this.maxAtlasPages);
      atlas.attach(this.gl);
      this._atlases.set(key, atlas);
    }
    atlas.refs++;
    return atlas;
  }

  /** @cold */
  releaseAtlas(atlas: GlyphAtlas): void {
    if (--atlas.refs > 0) return;
    atlas.detach();
    this._atlases.delete(atlas.key);
  }

  /** @cold */
  _attach(surface: Surface): void {
    this.surfaces.push(surface);
  }

  /** @cold */
  _detach(surface: Surface): void {
    const i = this.surfaces.indexOf(surface);
    if (i >= 0) this.surfaces.splice(i, 1);
    if (this.surfaces.length === 0) this.destroy();
  }

  /** @cold Releases the context. Called after the last Surface detaches. */
  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    for (const atlas of this._atlases.values()) atlas.detach();
    this._atlases.clear();
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  /** @cold */
  private _onLost(): void {
    this.lost = true;
    const t = this._lossTimes;
    const now = performance.now();
    t[this.stats.contextLosses++ % 3] = now;
    if (now - Math.min(t[0]!, t[1]!, t[2]!) < 60_000) this.failed = true;
    this._programs.clear();
    for (const s of this.surfaces.slice()) {
      s.graph?.lost();
      s.onLost?.();
    }
  }

  /** @cold Rebuilds programs and atlases; Surfaces re-create their buffers and lay out again. */
  private _onRestored(): void {
    if (this._destroyed) return;
    this.lost = false;
    this.stats.restores++;
    this._programs.clear();
    this._init();
    for (let i = 0; i < this.surfaces.length; i++) this.surfaces[i]!._restore();
  }

  /**
   * @hot Renders one Surface (stage 7). Re-applies every piece of GL state the core relies on first,
   * since nothing may carry over from the previous Surface (§7.6.4). In shared mode the result is
   * copied to the Surface's own canvas immediately.
   */
  render(surface: Surface): void {
    if (this.lost) return;
    const gl = this.gl;
    const w = surface.width;
    const h = surface.height;
    const y0 = this._place(surface);
    const g = surface.graph;
    if (g === null || !g.any) {
      // The default (§7.5.1): straight to the canvas, no offscreen target.
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._scene(surface, y0, null);
      this._chrome(surface, y0);
    } else {
      g.begin(y0);
      if (g.postCount > 0 && g.ready()) {
        if (!g.sceneValid) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, g.sceneTarget.framebuffer);
          this._scene(surface, 0, g);
          if (g.chromeInScene) this._chrome(surface, 0);
          g.sceneValid = true;
        }
        g.runPost(y0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!g.chromeInScene) {
          this._state(y0, w, h);
          this._chrome(surface, y0);
        }
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        this._scene(surface, y0, g);
        this._chrome(surface, y0);
      }
    }
    gl.bindVertexArray(null);
    this._current = null;
    this.stats.drawCalls = surface.counters[C_DRAW_CALLS]!;
    if (this.shared) surface._present(this.canvas, y0);
  }

  /** @hot Where `surface` is drawn in the Device's canvas: sets `_x0`, returns the GL y of its bottom edge. */
  protected _place(surface: Surface): number {
    if (!this.shared) return 0;
    const c = this.canvas;
    const w = surface.width;
    const h = surface.height;
    if (c.width < w || c.height < h) {
      c.width = Math.max(c.width, w);
      c.height = Math.max(c.height, h);
    }
    return c.height - h;
  }

  /** @hot The state the core's draws rely on, re-applied after plugin passes (§7.5.2). */
  private _state(y0: number, w: number, h: number): void {
    const gl = this.gl;
    gl.viewport(this._x0, y0, w, h);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(this._x0, y0, w, h);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  /** @hot The scene layer into the bound framebuffer: background, text and the scene-stage passes. */
  private _scene(surface: Surface, y0: number, g: FrameGraph | null): void {
    const gl = this.gl;
    const w = surface.width;
    const h = surface.height;
    const counters = surface.counters;
    gl.viewport(this._x0, y0, w, h);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(this._x0, y0, w, h);
    const bg = surface.background;
    gl.clearColor(((bg >>> 24) & 255) / 255, ((bg >>> 16) & 255) / 255, ((bg >>> 8) & 255) / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (g !== null && g.runScene(STAGE_SCENE_BG, y0) > 0) this._state(y0, w, h);

    const textScissorY = y0 + h - surface.textY - surface.textH;
    const tx = this._x0 + surface.textX;
    if (surface.underRects > 0) {
      gl.scissor(tx, textScissorY, surface.textW, surface.textH);
      this._rects(surface, w, h, 0, surface.underRects, counters);
    }

    const atlas = surface.atlas;
    if (surface.streams.top > 0 && atlas.monoTexture !== null && atlas.tableTexture !== null) {
      atlas.ensureTextures();
      const p = this._glyph;
      this._use(p.program, counters);
      gl.bindVertexArray(surface.glyphVao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas.monoTexture);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas.colorTexture);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, atlas.tableTexture);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, surface.rowTexture);
      gl.uniform2f(p.uView, w, h);
      gl.uniform2i(p.uTop, surface.topLine, surface.leftCol);
      // Fractional values go through a typed array: a double passed to a GL call is boxed (MEM-2).
      const u = this._uniforms;
      u[0] = surface.fracX;
      u[1] = surface.fracY;
      u[2] = surface.gamma;
      gl.uniform2fv(p.uFrac, u, 0, 2);
      gl.uniform2f(p.uOrigin, surface.textX, surface.textY);
      gl.uniform2f(p.uCell, atlas.font.cellW, atlas.font.lineH);
      gl.uniform1f(p.uPad, atlas.pad);
      gl.uniform1fv(p.uGamma, u, 2, 1);
      gl.uniform1i(p.uGutter, 0);
      gl.scissor(tx, textScissorY, surface.textW, surface.textH);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, surface.streams.top);
      counters[C_DRAW_CALLS] = counters[C_DRAW_CALLS]! + 1;
      if (surface.gutterX >= 0) {
        gl.uniform1i(p.uGutter, 1);
        gl.uniform2f(p.uOrigin, surface.gutterX, surface.textY);
        gl.scissor(this._x0, textScissorY, surface.textX, surface.textH);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, surface.streams.top);
        counters[C_DRAW_CALLS] = counters[C_DRAW_CALLS]! + 1;
      }
    }
    if (g !== null && g.runScene(STAGE_SCENE_TEXT, y0) > 0) this._state(y0, w, h);
    if (surface.textRects > 0) {
      gl.scissor(tx, textScissorY, surface.textW, surface.textH);
      this._rects(surface, w, h, surface.underRects, surface.textRects, counters);
    }
    if (g !== null && g.runScene(STAGE_SCENE_OVERLAY, y0) > 0) this._state(y0, w, h);
  }

  /** @hot The chrome layer (scrollbars and other rects outside the text), drawn after the post chain unless a pass includes it. */
  private _chrome(surface: Surface, y0: number): void {
    const overEnd = surface.underRects + surface.textRects;
    if (surface.rectCount <= overEnd) return;
    const gl = this.gl;
    gl.scissor(this._x0, y0, surface.width, surface.height);
    this._rects(surface, surface.width, surface.height, overEnd, surface.rectCount - overEnd, surface.counters);
  }

  /** @hot Plugin code may have changed any GL state: the next core draw re-binds its program. */
  _invalidateState(): void {
    this._current = null;
  }

  /** @hot Draws `count` rectangles from `first` under the current scissor. */
  private _rects(surface: Surface, w: number, h: number, first: number, count: number, counters: Float64Array): void {
    const gl = this.gl;
    const p = this._rect;
    this._use(p.program, counters);
    gl.bindVertexArray(surface.rectVao);
    surface._pointRects(gl, first);
    gl.uniform2f(p.uView, w, h);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    counters[C_DRAW_CALLS] = counters[C_DRAW_CALLS]! + 1;
  }

  /** @hot */
  private _use(program: WebGLProgram, counters: Float64Array): void {
    if (this._current !== program) {
      this.gl.useProgram(program);
      this._current = program;
      counters[C_PROGRAM_SWITCHES] = counters[C_PROGRAM_SWITCHES]! + 1;
      this.stats.programSwitches++;
    }
  }
}
