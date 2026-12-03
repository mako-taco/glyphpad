import {
  C_DRAW_CALLS,
  C_GPU_PASS_US,
  C_PASSES,
  type DeviceContext,
  type EditorView,
  FRAME_FLOATS,
  frameClock,
  type GpuDevice,
  type PassBudget,
  type PassCaps,
  type PassContext,
  type PassFormat,
  type PassIO,
  type PassProgram,
  type PassTarget,
  type PassTexture,
  type RenderPassSpec,
  type TargetDesc,
  type TextureDesc,
  STAGE_POST,
  STAGE_SCENE_BG,
  STAGE_SCENE_OVERLAY,
  STAGE_SCENE_TEXT,
  type Surface,
} from '../index.js';
import type { FrameData } from '../render/frame-info.js';
import { passBudget } from './pass.js';

// Frame graph (plan §7.5.1): runs the plugin passes of one Surface. It exists only while the
// configuration has a `renderPass`; with none, or none enabled, the Device draws straight to the
// canvas as before. Enabled post passes render the scene into an RGBA8 scene target and ping-pong
// through pooled targets, the last writing to the canvas; scrollbars are drawn afterwards. The
// lists of active passes are rebuilt only when the set of enabled passes changes.

const STAGES: Readonly<Record<string, number>> = {
  'scene:afterBackground': STAGE_SCENE_BG,
  'scene:afterText': STAGE_SCENE_TEXT,
  'scene:overlay': STAGE_SCENE_OVERLAY,
  post: STAGE_POST,
};

const UNSET = 0;
const READY = 1;
const FAILED = 2;

/** Frames over the pass allowance (§7.5.6) before `budgetexceeded`. */
const OVER_FRAMES = 30;
/** Post targets are kept this long after the last post pass is disabled (§7.5.1). */
export const RELEASE_MS = 2000;
const LOSSES_TO_DISABLE = 3;
const QUERIES = 4;

/** The `GlyphpadFrame` block, inserted by `#include <glyphpad/frame>` (binding point 0); offsets in render/frame-info.ts. */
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

export const FULLSCREEN_VS = `#version 300 es
out vec2 vUV;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUV = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const COPY_FS = `#version 300 es
precision mediump float;
uniform sampler2D uInput;
in vec2 vUV;
out vec4 outColor;
void main() { outColor = texture(uInput, vUV); }
`;

const INCLUDE = /^[ \t]*#include\s+<glyphpad\/frame>[ \t]*$/m;
const TIME_ELAPSED = 0x88bf;

/**
 * @cold Dev builds (§7.5.5): rewrites the `0:LINE:` references of a compile log to lines of the
 * pass's own source, `<glyphpad/frame>:LINE` inside the include, and quotes each source line.
 */
export function mapShaderLog(log: string, source: string, kind: string): string {
  const m = INCLUDE.exec(source);
  const at = m ? source.slice(0, m.index).split('\n').length : 0;
  const added = m ? FRAME_GLSL.split('\n').length - 1 : 0;
  const lines = source.split('\n');
  return log
    .split('\n')
    .map((entry) =>
      entry.replace(/\b\d+:(\d+):/, (_all, l: string) => {
        let n = Number(l);
        if (m && n >= at && n <= at + added) return `<glyphpad/frame>:${n - at + 1}:`;
        if (m && n > at) n -= added;
        return `${kind}:${n}:`;
      }) + quote(entry, lines, at, added),
    )
    .join('\n');
}

/** @cold */
function quote(entry: string, lines: readonly string[], at: number, added: number): string {
  const r = /\b\d+:(\d+):/.exec(entry);
  if (r === null) return '';
  let n = Number(r[1]);
  if (at > 0 && n >= at && n <= at + added) return '';
  if (at > 0 && n > at) n -= added;
  const text = lines[n - 1];
  return text === undefined ? '' : `\n    ${n} | ${text.trim()}`;
}

/** A program shared by every pass with the same sources on one Device (§7.6.6). */
export class SharedProgram implements PassProgram {
  program: WebGLProgram | null;
  linked = false;
  error: string | null = null;
  refs = 0;
  private readonly _locations = new Map<string, WebGLUniformLocation | null>();
  /** Dev builds: the sources, for line mapping. */
  private _sources?: readonly string[];

  /** @cold */
  constructor(
    private readonly _device: GpuDevice,
    readonly key: string,
    vs: string,
    fs: string,
  ) {
    if (__DEV__) this._sources = [vs, fs];
    const gl = _device.gl;
    const p = gl.createProgram();
    for (let i = 0; i < 2; i++) {
      const sh = gl.createShader(i === 0 ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)!;
      gl.shaderSource(sh, preprocess(i === 0 ? vs : fs));
      gl.compileShader(sh);
      gl.attachShader(p, sh);
      gl.deleteShader(sh);
    }
    gl.linkProgram(p);
    this.program = p;
  }

  /** @hot True once linked; polls COMPLETION_STATUS_KHR while an asynchronous compile runs. */
  get ready(): boolean {
    if (this.linked) return true;
    if (this.error !== null || this.program === null) return false;
    const gl = this._device.gl;
    const ext = this._device.passCaps.parallelCompile;
    if (ext && gl.getProgramParameter(this.program, 0x91b1 /* COMPLETION_STATUS_KHR */) === false) return false;
    this._finish();
    return this.linked;
  }

  /** @cold */
  private _finish(): void {
    const gl = this._device.gl;
    const p = this.program!;
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      if (gl.isContextLost()) return;
      const shaders = gl.getAttachedShaders(p) ?? [];
      const logs = shaders
        .map((s) => {
          let log = gl.getShaderInfoLog(s);
          if (__DEV__ && log) {
            const vertex = gl.getShaderParameter(s, gl.SHADER_TYPE) === gl.VERTEX_SHADER;
            log = mapShaderLog(log.trim(), this._sources![vertex ? 0 : 1]!, vertex ? 'vertex' : 'fragment');
          }
          return log;
        })
        .filter((l) => l);
      this.error = `${logs.join('\n')}${gl.getProgramInfoLog(p) ?? ''}`.trim() || 'program link failed';
      return;
    }
    const block = gl.getUniformBlockIndex(p, 'GlyphpadFrame');
    if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(p, block, 0);
    this.linked = true;
  }

  /** @hot */
  uniform(name: string): WebGLUniformLocation | null {
    let loc = this._locations.get(name);
    if (loc === undefined) {
      loc = this.program === null ? null : this._device.gl.getUniformLocation(this.program, name);
      this._locations.set(name, loc);
    }
    return loc;
  }

  /**
   * @cold Unused programs stay compiled in the Device's cache: a reconfigured pass (a new strength,
   * a toggle) gets its program back linked instead of compiling it again.
   */
  release(): void {
    if (this.refs > 0) this.refs--;
  }
}

/** @cold */
function preprocess(src: string): string {
  return INCLUDE.test(src) ? src.replace(INCLUDE, FRAME_GLSL) : src;
}

/** @cold The shared program for a pair of sources, compiled on first use. */
export function acquireProgram(device: GpuDevice, vs: string, fs: string): SharedProgram {
  const key = `${vs}\u0000${fs}`;
  let p = device._programs.get(key);
  if (p === undefined) {
    p = new SharedProgram(device, key, vs, fs);
    device._programs.set(key, p);
  }
  p.refs++;
  return p;
}

const FORMATS: Readonly<Record<PassFormat, readonly [number, number, number, number]>> = {
  // internal format, format, type, bytes per texel
  rgba8: [0x8058, 0x1908, 0x1401, 4],
  rgba16f: [0x881a, 0x1908, 0x140b, 8],
  r8: [0x8229, 0x1903, 0x1401, 1],
};

/** A texture created by a pass, or the empty input of scene stages. */
class Texture implements PassTexture {
  constructor(
    public texture: WebGLTexture | null,
    public width: number,
    public height: number,
  ) {}
}

/** A render target: a texture and its framebuffer, or the canvas (both null). */
export class Target implements PassTarget {
  framebuffer: WebGLFramebuffer | null = null;
  texture: WebGLTexture | null = null;
  width = 0;
  height = 0;
  bytes = 0;

  /** @cold */
  constructor(
    readonly scale: number,
    readonly format: PassFormat,
    readonly filter: 'linear' | 'nearest',
  ) {}

  /** @cold (Re)allocates storage for a canvas of `w` × `h` device px. */
  allocate(gl: WebGL2RenderingContext, w: number, h: number): void {
    this.free(gl);
    const tw = Math.max(1, Math.round(w * this.scale));
    const th = Math.max(1, Math.round(h * this.scale));
    const f = FORMATS[this.format];
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const filter = this.filter === 'linear' ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, f[0], tw, th);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    // Targets start cleared (contents are undefined otherwise, and after a restore).
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.texture = tex;
    this.framebuffer = fb;
    this.width = tw;
    this.height = th;
    this.bytes = tw * th * f[3];
  }

  /** @cold */
  free(gl: WebGL2RenderingContext | null): void {
    if (gl !== null && this.texture !== null) {
      gl.deleteFramebuffer(this.framebuffer);
      gl.deleteTexture(this.texture);
    }
    this.texture = null;
    this.framebuffer = null;
    this.bytes = 0;
  }
}

/** @cold Programs, buffers and textures a pass created in one scope. */
class Resources {
  restored = false;
  readonly programs: SharedProgram[] = [];
  readonly buffers: WebGLBuffer[] = [];
  readonly textures: Texture[] = [];

  constructor(readonly _device: GpuDevice) {}

  get gl(): WebGL2RenderingContext {
    return this._device.gl;
  }

  get caps(): PassCaps {
    return this._device.passCaps;
  }

  /** @cold */
  program(vs: string | null, fs: string): PassProgram {
    const p = acquireProgram(this._device, vs ?? FULLSCREEN_VS, fs);
    this.programs.push(p);
    return p;
  }

  /** @cold */
  buffer(): WebGLBuffer {
    const b = this.gl.createBuffer();
    this.buffers.push(b);
    return b;
  }

  /** @cold */
  texture(desc: TextureDesc): PassTexture {
    const gl = this.gl;
    const f = FORMATS[desc.format ?? 'rgba8'];
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const filter = desc.filter === 'nearest' ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, f[0], desc.width, desc.height);
    if (desc.data) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, desc.width, desc.height, f[1], f[2], desc.data);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const t = new Texture(tex, desc.width, desc.height);
    this.textures.push(t);
    return t;
  }

  /** @cold Deletes everything; `gl` null after a context loss (handles are dead). */
  free(gl: WebGL2RenderingContext | null): void {
    for (const p of this.programs) p.release();
    if (gl !== null) {
      for (const b of this.buffers) gl.deleteBuffer(b);
      for (const t of this.textures) gl.deleteTexture(t.texture);
    }
    this.programs.length = this.buffers.length = this.textures.length = 0;
  }
}

/** @cold Device-scoped resources of one pass id (§7.6.6), refcounted by the Surfaces using the pass. */
class DeviceScope extends Resources implements DeviceContext {
  refs = 0;
  ready = false;
}

/** Device scopes by Device and pass id. */
const scopes = new WeakMap<GpuDevice, Map<string, DeviceScope>>();

/** @cold The resources of one pass on one Surface. */
class Context extends Resources implements PassContext {
  readonly targets: Target[] = [];
  scope: DeviceScope | null = null;

  constructor(
    readonly id: string,
    private readonly _graph: FrameGraph,
  ) {
    super(_graph.device);
  }

  get view(): EditorView {
    return this._graph.view;
  }

  get device(): DeviceContext {
    return this.scope!;
  }

  /** @cold */
  target(desc: TargetDesc = {}): PassTarget {
    const t = new Target(desc.scale ?? 1, desc.format ?? 'rgba8', desc.filter ?? 'linear');
    const s = this._graph.surface;
    t.allocate(this.gl, s.width, s.height);
    this.targets.push(t);
    return t;
  }

  /** @cold */
  persistentTarget(desc?: TargetDesc): PassTarget {
    return this.target(desc);
  }

  /** @hot */
  drawFullscreen(): void {
    this._graph.drawFullscreen();
  }

  /** @cold */
  override free(gl: WebGL2RenderingContext | null): void {
    super.free(gl);
    for (const t of this.targets) t.free(gl);
    this.targets.length = 0;
  }
}

/** @cold One registered pass on this Surface. */
class Slot {
  readonly stage: number;
  readonly text: boolean;
  readonly chrome: boolean;
  state = UNSET;
  ctx: Context | null = null;
  on = false;
  /** Set after a context restore, until setup has run again. */
  restored = false;
  losses = 0;
  cpuMs = 0;
  over = 0;
  error: string | null = null;
  scope: DeviceScope | null = null;
  /** GPU time of the last measured frame in µs, -1 while unknown. */
  gpuUs = -1;
  readonly queries: (WebGLQuery | null)[] = [null, null, null, null];
  qHead = 0;
  qCount = 0;

  constructor(readonly spec: RenderPassSpec) {
    this.stage = STAGES[spec.stage] ?? STAGE_POST;
    this.text = spec.region === 'text';
    this.chrome = this.stage === STAGE_POST && spec.includeChrome === true;
  }
}

/** Reused for every pass call (MEM-3). */
class IO implements PassIO {
  input: PassTexture;
  scene: PassTexture;
  output: PassTarget;
  readonly viewport = new Int32Array(4);
  constructor(empty: PassTexture, canvas: PassTarget) {
    this.input = empty;
    this.scene = empty;
    this.output = canvas;
  }
}

export interface PassStat {
  readonly id: string;
  readonly stage: string;
  readonly enabled: boolean;
  readonly failed: boolean;
  readonly error: string | null;
  /** CPU ms of the pass's last frame (enabled, update and render). */
  readonly cpuMs: number;
  /** GPU µs of a recent frame (a few frames late), -1 while unknown. */
  readonly gpuUs: number;
  /** Bytes of targets the pass created. */
  readonly gpuBytes: number;
}

export class FrameGraph {
  /** Active passes per stage, in order; rebuilt only when the enabled set changes. */
  readonly active: Slot[][] = [[], [], [], []];
  /** Any pass enabled. */
  any = false;
  postCount = 0;
  /** An enabled post pass processes the chrome too: scrollbars are drawn into the scene. */
  chromeInScene = false;
  /** The scene target holds this frame's scene (scene caching, §7.5.1). */
  sceneValid = false;
  /** Frame-graph compilations (enabled-set changes), for tests. */
  compiles = 0;
  /** A pass wants to be on but its program is still compiling: run another frame. */
  pending = false;
  /** Id of a pass that stayed over budget this frame (the view emits `budgetexceeded`), or ''. */
  overBudget = '';
  readonly errors = new Map<string, string>();

  private _slots: Slot[] = [];
  private _scene: Target | null = null;
  private readonly _ping: (Target | null)[] = [null, null];
  private readonly _canvas = new Target(1, 'rgba8', 'nearest');
  private readonly _empty = new Texture(null, 0, 0);
  private readonly _io: IO;
  private _ubo: WebGLBuffer | null = null;
  private _vao: WebGLVertexArrayObject | null = null;
  private _copy: SharedProgram | null = null;
  private _width = 0;
  private _height = 0;
  private _releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private _underFrames = 0;
  private _gpuUs = -1;
  private _limits: Required<PassBudget>;
  /** [quality]: a typed slot, as the value moves between 0.25 and 1 at run time. */
  private readonly _q = new Float64Array([1]);
  private readonly _reported = new Set<string>();
  private _overlay: HTMLCanvasElement | null = null;
  private _drew2d = false;
  private _destroyed = false;
  private _stale = false;

  /** @cold */
  constructor(
    readonly device: GpuDevice,
    readonly surface: Surface,
    readonly view: EditorView,
    readonly frame: FrameData,
  ) {
    this._io = new IO(this._empty, this._canvas);
    this._limits = view.state.facet(passBudget);
  }

  /** @cold Takes the configuration's passes: keeps slots of specs still present, frees the rest. */
  sync(specs: readonly RenderPassSpec[]): void {
    const old = this._slots;
    const next: Slot[] = [];
    for (const spec of specs) {
      const i = old.findIndex((s) => s.spec === spec);
      next.push(i >= 0 ? old.splice(i, 1)[0]! : new Slot(spec));
    }
    for (const s of old) this._dispose(s);
    this._limits = this.view.state.facet(passBudget);
    next.sort((a, b) => a.stage - b.stage || (a.spec.order ?? 0) - (b.spec.order ?? 0));
    this._slots = next;
    this._compile();
  }

  get slotCount(): number {
    return this._slots.length;
  }

  /**
   * @hot Stage 7, before drawing: asks every pass whether it's on and sets up newly enabled ones.
   * Returns true if any pass is enabled.
   */
  prepare(): boolean {
    const slots = this._slots;
    const frame = this.frame;
    const view = this.view;
    this.overBudget = '';
    if (!view.capabilities.gpuPasses) return this._prepare2d();
    let changed = false;
    this.pending = false;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]!;
      let want = false;
      if (s.state !== FAILED) {
        const t0 = frameClock();
        want = this._enabled(s, frame, view);
        if (want && s.state === UNSET) this._setup(s);
        if (want && s.state === READY && !this._linked(s)) want = false;
        s.cpuMs = frameClock() - t0;
      }
      if (want !== s.on) {
        s.on = want;
        changed = true;
      }
    }
    if (changed || this._stale) {
      this._stale = false;
      this._compile();
    }
    // Scene-stage passes are part of the scene and may animate: no caching while one is on.
    if (this.active[0]!.length + this.active[1]!.length + this.active[2]!.length > 0) this.sceneValid = false;
    return this.any;
  }

  /** @cold Without GPU passes (§7.5.6): `renderpassunsupported` once per pass id, and `fallback2d` on a 2D overlay. */
  private _prepare2d(): boolean {
    const frame = this.frame;
    const view = this.view;
    let ctx: CanvasRenderingContext2D | null = null;
    for (const s of this._slots) {
      if (s.state === FAILED || !this._enabled(s, frame, view)) continue;
      const id = s.spec.id;
      if (!this._reported.has(id)) {
        this._reported.add(id);
        view._passEmit('renderpassunsupported', id);
      }
      const draw = s.spec.fallback2d;
      if (draw === undefined) continue;
      ctx ??= this._overlay2d();
      if (ctx === null) break;
      try {
        draw.call(s.spec, ctx, frame);
      } catch (e) {
        this._fail(s, e);
      }
    }
    if (ctx === null && this._drew2d) this._overlay2d();
    this._drew2d = ctx !== null;
    this.any = false;
    return false;
  }

  /** @cold The 2D overlay over the view, sized to the canvas and cleared. */
  private _overlay2d(): CanvasRenderingContext2D | null {
    const s = this.surface;
    let c = this._overlay;
    if (c === null) {
      c = document.createElement('canvas');
      c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
      this.view.dom.appendChild(c);
      this._overlay = c;
    }
    if (c.width !== s.width || c.height !== s.height) {
      c.width = s.width;
      c.height = s.height;
    }
    const ctx = c.getContext('2d');
    if (ctx === null) return null;
    ctx.resetTransform();
    ctx.clearRect(0, 0, c.width, c.height);
    return ctx;
  }

  /** @hot */
  private _enabled(s: Slot, frame: FrameData, view: EditorView): boolean {
    const fn = s.spec.enabled;
    if (fn === undefined) return true;
    try {
      return fn.call(s.spec, frame, view) === true;
    } catch (e) {
      this._fail(s, e);
      return false;
    }
  }

  /** @hot Programs linked; a failed link disables the pass. */
  private _linked(s: Slot): boolean {
    const programs = s.ctx!.programs;
    for (let i = 0; i < programs.length; i++) {
      const p = programs[i]!;
      if (p.ready) continue;
      if (p.error !== null) this._fail(s, p.error);
      else this.pending = true;
      return false;
    }
    return true;
  }

  /** @cold Lazy setup (§7.5.5): the first time the pass is enabled, and after a context restore. */
  private _setup(s: Slot): void {
    const ctx = s.ctx ?? new Context(s.spec.id, this);
    s.ctx = ctx;
    ctx.restored = s.restored;
    try {
      const scope = (s.scope ??= this._acquire(s.spec.id));
      ctx.scope = scope;
      if (!scope.ready) {
        s.spec.setupDevice?.(scope);
        scope.ready = true;
        scope.restored = false;
      }
      s.spec.setup?.(ctx);
      s.state = READY;
    } catch (e) {
      this._fail(s, e);
    }
    ctx.restored = false;
    s.restored = false;
  }

  /** @cold Disables a pass after an error (§7.5.5); the editor keeps drawing without it. */
  private _fail(s: Slot, e: unknown): void {
    s.state = FAILED;
    s.on = false;
    s.error = e instanceof Error ? e.message : String(e);
    this.errors.set(s.spec.id, s.error);
    if (__DEV__) console.error(`glyphpad: render pass '${s.spec.id}' disabled:`, e);
    this._dispose(s);
    this.view._passFailed(s.spec.id, s.error);
    // The active lists may be mid-iteration (a pass threw while the chain ran): rebuilt next frame.
    this._stale = true;
  }

  /** @cold Rebuilds the per-stage lists of enabled passes. */
  private _compile(): void {
    this.compiles++;
    let post = 0;
    let chrome = false;
    for (const list of this.active) list.length = 0;
    for (const s of this._slots) {
      if (!s.on || s.state !== READY) continue;
      this.active[s.stage]!.push(s);
      if (s.stage === STAGE_POST) post++;
      if (s.chrome) chrome = true;
    }
    const hadPost = this.postCount > 0;
    this.postCount = post;
    this.chromeInScene = chrome;
    this.any = this.active[0]!.length + this.active[1]!.length + this.active[2]!.length + post > 0;
    this.sceneValid = false;
    if (post > 0 && this._releaseTimer !== null) {
      clearTimeout(this._releaseTimer);
      this._releaseTimer = null;
    } else if (post === 0 && hadPost && this._scene !== null && this._releaseTimer === null) {
      this._releaseTimer = setTimeout(() => {
        this._releaseTimer = null;
        if (this.postCount === 0) this._releaseTargets();
      }, RELEASE_MS);
    }
  }

  /** @cold */
  private _releaseTargets(): void {
    const gl = this.device.lost ? null : this.device.gl;
    this._scene?.free(gl);
    this._scene = null;
    for (let i = 0; i < 2; i++) {
      this._ping[i]?.free(gl);
      this._ping[i] = null;
    }
    this.sceneValid = false;
  }

  /** Targets the frame graph and its passes hold. */
  get targetsAlive(): number {
    let n = (this._scene?.texture ? 1 : 0) + (this._ping[0]?.texture ? 1 : 0) + (this._ping[1]?.texture ? 1 : 0);
    for (let i = 0; i < this._slots.length; i++) {
      const ctx = this._slots[i]!.ctx;
      if (ctx !== null) n += ctx.targets.length;
    }
    return n;
  }

  /** Bytes of offscreen targets (scene, ping-pong and pass targets). */
  get gpuBytes(): number {
    let n = (this._scene?.bytes ?? 0) + (this._ping[0]?.bytes ?? 0) + (this._ping[1]?.bytes ?? 0);
    for (let i = 0; i < this._slots.length; i++) {
      const ctx = this._slots[i]!.ctx;
      if (ctx === null) continue;
      for (let t = 0; t < ctx.targets.length; t++) n += ctx.targets[t]!.bytes;
    }
    return n;
  }

  /**
   * @hot Called by the Device before drawing with passes: uploads FrameInfo to binding 0, allocates
   * or resizes targets, and collects finished GPU timings.
   */
  begin(y0: number): void {
    const gl = this.device.gl;
    const s = this.surface;
    const f = this.frame;
    f.surfaceOrigin[1] = y0;
    f.data[FRAME_FLOATS - 1] = this._q[0]!;
    f.pack();
    if (this._ubo === null) this._createGpu();
    gl.bindBuffer(gl.UNIFORM_BUFFER, this._ubo);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, f.data, 0, FRAME_FLOATS);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this._ubo);
    if (s.width !== this._width || s.height !== this._height) this._resize();
    if (this.postCount > 0) {
      if (this._scene === null || this._scene.texture === null) this._allocateScene();
      // Pass i of n writes ping[i & 1], the last writes the canvas: a second target only for n ≥ 3.
      if (this.postCount > 1 && !this._hasPing(0)) this._allocatePing(0);
      if (this.postCount > 2 && !this._hasPing(1)) this._allocatePing(1);
    }
    const c = this._canvas;
    c.width = s.width;
    c.height = s.height;
    this._pollQueries(gl);
  }

  /** @cold */
  private _createGpu(): void {
    const gl = this.device.gl;
    this._ubo = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, this._ubo);
    gl.bufferData(gl.UNIFORM_BUFFER, FRAME_FLOATS * 4, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);
    this._vao = gl.createVertexArray();
    this._copy = acquireProgram(this.device, FULLSCREEN_VS, COPY_FS);
  }

  /** @cold */
  private _allocateScene(): void {
    this._scene ??= new Target(1, 'rgba8', 'linear');
    this._scene.allocate(this.device.gl, this.surface.width, this.surface.height);
    this.sceneValid = false;
  }

  /** @hot */
  private _hasPing(i: number): boolean {
    const t = this._ping[i];
    return t !== null && t !== undefined && t.texture !== null;
  }

  /** @cold */
  private _allocatePing(i: number): void {
    const t = (this._ping[i] ??= new Target(1, 'rgba8', 'linear'));
    t.allocate(this.device.gl, this.surface.width, this.surface.height);
  }

  /** @cold The canvas size or DPR changed: targets follow, and passes hear about it. */
  private _resize(): void {
    const gl = this.device.gl;
    const s = this.surface;
    this._width = s.width;
    this._height = s.height;
    if (this._scene?.texture) this._allocateScene();
    for (let i = 0; i < 2; i++) if (this._ping[i]?.texture) this._allocatePing(i);
    for (const slot of this._slots) {
      const ctx = slot.ctx;
      if (ctx === null || slot.state !== READY) continue;
      for (const t of ctx.targets) t.allocate(gl, s.width, s.height);
      try {
        slot.spec.resize?.(ctx, this.frame);
      } catch (e) {
        this._fail(slot, e);
      }
    }
  }

  /** @hot The post chain can run: its pass-through program has linked. */
  ready(): boolean {
    if (this._copy !== null && this._copy.ready) return true;
    this.pending = true;
    return false;
  }

  /** @hot The scene texture the post chain reads. */
  get sceneTarget(): Target {
    return this._scene!;
  }

  /** @hot Runs the enabled passes of a scene stage into the bound target. Returns how many ran. */
  runScene(stage: number, y0: number): number {
    const list = this.active[stage]!;
    if (list.length === 0) return 0;
    const io = this._io;
    io.input = this._empty;
    io.scene = this._empty;
    io.output = this.postCount > 0 ? this._scene! : this._canvas;
    const s = this.surface;
    const vp = io.viewport;
    vp[0] = 0;
    vp[1] = this.postCount > 0 ? 0 : y0;
    vp[2] = s.width;
    vp[3] = s.height;
    for (let i = 0; i < list.length; i++) {
      const slot = list[i]!;
      this._scissor(slot.text, vp[1]!);
      this._run(slot, io);
    }
    return list.length;
  }

  /**
   * @hot The post chain: scene → pass 1 → … → canvas (§7.5.1). Each pass draws into the next
   * ping-pong target, the last into the canvas region at `y0`.
   */
  runPost(y0: number): void {
    const gl = this.device.gl;
    const list = this.active[STAGE_POST]!;
    const n = list.length;
    const io = this._io;
    const s = this.surface;
    const scene = this._scene!;
    io.scene = scene;
    let input: PassTexture = scene;
    for (let i = 0; i < n; i++) {
      const slot = list[i]!;
      const last = i === n - 1;
      const out: Target = last ? this._canvas : this._ping[i & 1]!;
      const vy = last ? y0 : 0;
      gl.bindFramebuffer(gl.FRAMEBUFFER, out.framebuffer);
      gl.viewport(0, vy, s.width, s.height);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.SCISSOR_TEST);
      io.input = input;
      io.output = out;
      const vp = io.viewport;
      vp[0] = 0;
      vp[1] = vy;
      vp[2] = s.width;
      vp[3] = s.height;
      if (slot.text) this._copyOutsideText(input, vy);
      this._scissor(slot.text, vy);
      if (!this._run(slot, io)) {
        // The pass failed mid-chain: pass its input through so the chain stays whole.
        gl.bindFramebuffer(gl.FRAMEBUFFER, out.framebuffer);
        gl.viewport(0, vy, s.width, s.height);
        gl.scissor(0, vy, s.width, s.height);
        this._blit(input);
      }
      input = out;
    }
  }

  /** @hot Calls one pass's render; false if it threw (the pass is then disabled). */
  private _run(slot: Slot, io: IO): boolean {
    if (slot.state !== READY) return false;
    const c = this.surface.counters;
    const t0 = frameClock();
    let failed = false;
    let error: unknown = null;
    const timed = this._beginQuery(slot);
    try {
      slot.spec.render(slot.ctx!, this.frame, io);
    } catch (e) {
      failed = true;
      error = e;
    }
    if (timed) this.device.gl.endQuery(TIME_ELAPSED);
    this.device._invalidateState();
    c[C_PASSES] = c[C_PASSES]! + 1;
    if (failed) {
      this._fail(slot, error);
      return false;
    }
    slot.cpuMs = frameClock() - t0 + slot.cpuMs;
    this._budget(slot);
    return true;
  }

  /**
   * @hot §7.5.6: 30 frames over the CPU or GPU allowance lower `quality` and emit `budgetexceeded`;
   * with `autoDisable` the pass is turned off.
   */
  private _budget(slot: Slot): void {
    const b = this._limits;
    const q = this._q;
    if (slot.cpuMs <= b.cpuMs && slot.gpuUs <= b.gpuMs * 1000) {
      slot.over = 0;
      if (++this._underFrames >= 120 && q[0]! < 1) {
        this._underFrames = 0;
        q[0] = Math.min(1, q[0]! + 0.25);
      }
      return;
    }
    this._underFrames = 0;
    if (++slot.over < OVER_FRAMES) return;
    slot.over = 0;
    q[0] = Math.max(0.25, q[0]! * 0.75);
    this.overBudget = slot.spec.id;
    // mem-allow: once, as the pass is turned off
    if (slot.spec.autoDisable ?? b.autoDisable) this._fail(slot, new Error('over budget, autoDisable'));
  }

  /** @hot */
  private _scissor(text: boolean, vy: number): void {
    const gl = this.device.gl;
    const s = this.surface;
    if (text) gl.scissor(s.textX, vy + s.height - s.textY - s.textH, s.textW, s.textH);
    else gl.scissor(0, vy, s.width, s.height);
  }

  /** @hot For `region: 'text'`: the input passes through outside the text area (up to 4 strips). */
  private _copyOutsideText(input: PassTexture, vy: number): void {
    const gl = this.device.gl;
    const s = this.surface;
    const right = s.textX + s.textW;
    const bottom = s.height - s.textY - s.textH;
    let any = false;
    if (s.textX > 0) any = this._strip(input, 0, vy, s.textX, s.height, any);
    if (right < s.width) any = this._strip(input, right, vy, s.width - right, s.height, any);
    if (bottom > 0) any = this._strip(input, s.textX, vy, s.textW, bottom, any);
    if (s.textY > 0) any = this._strip(input, s.textX, vy + s.height - s.textY, s.textW, s.textY, any);
    if (any) gl.bindVertexArray(null);
  }

  /** @hot */
  private _strip(input: PassTexture, x: number, y: number, w: number, h: number, bound: boolean): boolean {
    const gl = this.device.gl;
    if (!bound) {
      gl.useProgram(this._copy!.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, input.texture);
    }
    gl.scissor(x, y, w, h);
    this.drawFullscreen();
    return true;
  }

  /** @hot Copies `input` over the whole bound viewport. */
  private _blit(input: PassTexture): void {
    const gl = this.device.gl;
    if (this._copy === null || !this._copy.ready) return;
    gl.useProgram(this._copy.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, input.texture);
    this.drawFullscreen();
    this.device._invalidateState();
  }

  /** @hot */
  drawFullscreen(): void {
    const gl = this.device.gl;
    gl.bindVertexArray(this._vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const c = this.surface.counters;
    c[C_DRAW_CALLS] = c[C_DRAW_CALLS]! + 1;
  }

  /** @hot GPU time of the enabled passes, a few frames late (§7.5.6); -1 while unknown. */
  get gpuUs(): number {
    return this._gpuUs;
  }

  /** @hot One timer query per pass and frame, while fewer than 4 are in flight. */
  private _beginQuery(slot: Slot): boolean {
    if (!this.device.passCaps.timerQuery || slot.qCount === QUERIES) return false;
    const gl = this.device.gl;
    const i = (slot.qHead + slot.qCount) % QUERIES;
    let q = slot.queries[i]!;
    if (q === null) {
      q = gl.createQuery();
      slot.queries[i] = q;
    }
    gl.beginQuery(TIME_ELAPSED, q);
    slot.qCount++;
    return true;
  }

  /** @hot */
  private _pollQueries(gl: WebGL2RenderingContext): void {
    // GPU_DISJOINT is read only when a result is ready: a getParameter is a synchronous round trip.
    let disjoint = -1;
    let total = -1;
    for (let k = 0; k < this._slots.length; k++) {
      const s = this._slots[k]!;
      while (s.qCount > 0) {
        const q = s.queries[s.qHead]!;
        if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) !== true) break;
        if (disjoint < 0) disjoint = gl.getParameter(0x8fbb /* GPU_DISJOINT_EXT */) === true ? 1 : 0;
        const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
        s.gpuUs = disjoint === 1 ? -1 : (ns / 1000) | 0;
        s.qHead = (s.qHead + 1) % QUERIES;
        s.qCount--;
      }
      if (s.on && s.gpuUs >= 0) total = (total < 0 ? 0 : total) + s.gpuUs;
    }
    this._gpuUs = total;
    const c = this.surface.counters;
    c[C_GPU_PASS_US] = total;
  }

  /** @cold */
  private _acquire(id: string): DeviceScope {
    let map = scopes.get(this.device);
    if (map === undefined) {
      map = new Map();
      scopes.set(this.device, map);
    }
    let scope = map.get(id);
    if (scope === undefined) {
      scope = new DeviceScope(this.device);
      map.set(id, scope);
    }
    scope.refs++;
    return scope;
  }

  /** @cold The last Surface using a pass id on this Device lets go: its Device resources are deleted. */
  private _releaseScope(s: Slot): void {
    const scope = s.scope;
    if (scope === null) return;
    s.scope = null;
    if (--scope.refs > 0) return;
    try {
      if (scope.ready) s.spec.disposeDevice?.(scope);
    } catch (e) {
      if (__DEV__) console.error(`glyphpad: render pass '${s.spec.id}' disposeDevice threw:`, e);
    }
    scope.free(this.device.lost ? null : this.device.gl);
    scopes.get(this.device)?.delete(s.spec.id);
  }

  /** @cold */
  private _freeQueries(s: Slot, gl: WebGL2RenderingContext | null): void {
    for (let i = 0; i < QUERIES; i++) {
      const q = s.queries[i]!;
      if (q !== null && gl !== null) gl.deleteQuery(q);
      s.queries[i] = null;
    }
    s.qHead = s.qCount = 0;
    s.gpuUs = -1;
  }

  /** @cold Context lost: every pass resource is dead; JS state is kept and setup re-runs on restore. */
  lost(): void {
    for (const s of this._slots) {
      if (s.on) s.losses++;
      else s.losses = 0;
      if (s.ctx !== null) s.ctx.free(null);
      const scope = s.scope;
      if (scope !== null && scope.ready) {
        scope.free(null);
        scope.ready = false;
        scope.restored = true;
      }
      this._freeQueries(s, null);
      if (s.state === READY) {
        s.state = UNSET;
        s.restored = true;
      }
      if (s.losses >= LOSSES_TO_DISABLE && s.state !== FAILED) this._fail(s, new Error(`active at ${LOSSES_TO_DISABLE} consecutive context losses`));
      s.on = false;
    }
    this._scene?.free(null);
    for (const t of this._ping) t?.free(null);
    this._ubo = null;
    this._vao = null;
    this._copy = null;
    this._width = this._height = 0;
    this._gpuUs = -1;
    this._compile();
  }

  /** @cold Per-pass statistics (§7.5.6). */
  stats(): readonly PassStat[] {
    return this._slots.map((s) => ({
      id: s.spec.id,
      stage: s.spec.stage,
      enabled: s.on,
      failed: s.state === FAILED,
      error: s.error,
      cpuMs: s.cpuMs,
      gpuUs: s.gpuUs,
      gpuBytes: s.ctx?.targets.reduce((n, t) => n + t.bytes, 0) ?? 0,
    }));
  }

  /** @cold */
  private _dispose(s: Slot): void {
    const gl = this.device.lost ? null : this.device.gl;
    this._freeQueries(s, gl);
    const ctx = s.ctx;
    if (ctx !== null) {
      try {
        s.spec.dispose?.(ctx);
      } catch (e) {
        if (__DEV__) console.error(`glyphpad: render pass '${s.spec.id}' dispose threw:`, e);
      }
      ctx.free(gl);
      s.ctx = null;
    }
    this._releaseScope(s);
  }

  /** @cold */
  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    for (const s of this._slots) this._dispose(s);
    this._slots = [];
    if (this._releaseTimer !== null) clearTimeout(this._releaseTimer);
    this._releaseTimer = null;
    this._releaseTargets();
    const gl = this.device.lost ? null : this.device.gl;
    if (gl !== null) {
      gl.deleteBuffer(this._ubo);
      gl.deleteVertexArray(this._vao);
    }
    this._overlay?.remove();
    this._overlay = null;
    this._copy?.release();
    this._ubo = null;
    this._vao = null;
    this._copy = null;
    this._compile();
  }
}
