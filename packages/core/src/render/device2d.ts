import { type AtlasFont, C_DRAW_CALLS, GLYPH_COLOR, GlyphAtlas, RECT_FLOATS, type RenderDevice, ROW_TEXEL_DIRTY, STREAM_COUNT, type Surface } from '../index.js';

// Canvas2DDevice (plan §7.4, §7.6.5), in glyphpad/canvas2d: the fallback renderer for pages without WebGL2, behind the
// same Device / Surface split as GpuDevice. It reads the same CPU-side data the GL path uploads:
// the instance streams, the row-slot texels, the rectangles, and a glyph atlas kept in CPU mode
// (one canvas per page layer). Monochrome glyphs are white coverage, so each (glyph, color) pair is
// tinted once into a cache canvas and drawn from there with drawImage. Plugin GPU passes don't run
// (§7.5.6); their `fallback2d` hooks draw on the view's 2D overlay as before.

const TINT_PAGE = 1024;
/** Atlas page size: every layer is an RGBA canvas (4 MB each). */
const CPU_PAGE = 1024;
const TINT_PAGES = 8;

type Ctx2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;

/** @cold */
function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/**
 * A glyph atlas that keeps every page layer as a canvas, which the renderer draws from, instead of
 * uploading one-shelf strips to textures.
 */
class CpuAtlas extends GlyphAtlas {
  private readonly _layers: [Ctx2D[], Ctx2D[]] = [[], []];
  private readonly _fontOf: [number[], number[]] = [[], []];

  constructor(key: string, font: AtlasFont, maxPages: number) {
    super(key, font, maxPages, CPU_PAGE);
  }

  /** @hot The canvas of a page layer (monochrome or color), or null before its first glyph. */
  layerCanvas(color: boolean, layer: number): AnyCanvas | null {
    return this._layers[color ? 1 : 0][layer]?.canvas ?? null;
  }

  protected override _target(color: boolean, layer: number, y: number, style: number): Ctx2D {
    const k = color ? 1 : 0;
    const ctx = this._layers[k][layer] ?? this._makeLayer(k, layer);
    if (this._fontOf[k][layer] !== style) {
      ctx.font = this._fonts[style]!;
      this._fontOf[k][layer] = style;
    }
    this._oy = y;
    return ctx;
  }

  /** @cold */
  private _makeLayer(k: number, layer: number): Ctx2D {
    const layers = this._layers[k as 0 | 1];
    while (layers.length <= layer) {
      const ctx = makeCanvas(CPU_PAGE, CPU_PAGE).getContext('2d') as Ctx2D;
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = '#fff';
      layers.push(ctx);
      this._fontOf[k as 0 | 1].push(-1);
    }
    return layers[layer]!;
  }
}

const cssColors = new Map<number, string>();

/** @cold A packed 0xRRGGBBAA color as a CSS string, cached. */
function cssMiss(c: number): string {
  const s = `rgba(${c >>> 24},${(c >>> 16) & 255},${(c >>> 8) & 255},${(c & 255) / 255})`;
  cssColors.set(c, s);
  return s;
}

/** @hot */
function css(c: number): string {
  const s = cssColors.get(c);
  return s === undefined ? cssMiss(c) : s;
}

/**
 * Tinted copies of one atlas's monochrome glyphs, keyed by (glyph, color), shelf-packed into a few
 * canvases. It is dropped when the atlas resets or the pages fill up.
 */
class TintCache {
  private readonly _slots = new Map<number, number>();
  private readonly _colors = new Map<number, number>();
  private _pages: AnyCanvas[] = [];
  private _ctxs: Ctx2D[] = [];
  private _x = new Uint16Array(256);
  private _y = new Uint16Array(256);
  private _p = new Uint8Array(256);
  private _count = 0;
  private _page = 0;
  private _shelfX = 0;
  private _shelfY = 0;
  private _scratch: AnyCanvas | null = null;
  private _scratchCtx: Ctx2D | null = null;
  generation = -1;
  /** Output of `lookup`: the cache canvas and position of the tinted glyph. */
  canvas: AnyCanvas | null = null;
  x = 0;
  y = 0;

  constructor(readonly atlas: CpuAtlas) {}

  /** @cold Forgets every tinted glyph (color indices stay, so keys stay valid). */
  clear(): void {
    this._slots.clear();
    this._count = 0;
    this._page = 0;
    this._shelfX = 0;
    this._shelfY = 0;
  }

  /** @hot Finds or makes the tinted glyph; false when there is no room this frame. */
  lookup(g: number, fg: number, tx: number, ty: number, layer: number, w: number, h: number): boolean {
    let ci = this._colors.get(fg);
    if (ci === undefined) ci = this._addColor(fg);
    const key = ci * 0x100000 + g;
    let slot = this._slots.get(key);
    if (slot === undefined) {
      slot = this._make(key, fg, tx, ty, layer, w, h);
      // Full: the cache was cleared (glyphs drawn earlier this frame are already on the canvas).
      if (slot === -2) slot = this._make(key, fg, tx, ty, layer, w, h);
      if (slot < 0) return false;
    }
    this.canvas = this._pages[this._p[slot]!]!;
    this.x = this._x[slot]!;
    this.y = this._y[slot]!;
    return true;
  }

  /** @cold */
  private _addColor(fg: number): number {
    const ci = this._colors.size;
    this._colors.set(fg, ci);
    return ci;
  }

  /** @cold Tints the glyph into a new slot. Returns -2 when the cache was full and has been cleared, -1 when the glyph can't be drawn. */
  private _make(key: number, fg: number, tx: number, ty: number, layer: number, w: number, h: number): number {
    if (this._shelfX + w > TINT_PAGE) {
      this._shelfX = 0;
      this._shelfY += h;
    }
    if (this._shelfY + h > TINT_PAGE) {
      this._shelfY = 0;
      this._page++;
    }
    if (this._page >= TINT_PAGES) {
      this.clear();
      return -2;
    }
    while (this._pages.length <= this._page) {
      const c = makeCanvas(TINT_PAGE, TINT_PAGE);
      this._pages.push(c);
      this._ctxs.push(c.getContext('2d') as Ctx2D);
    }
    const src = this.atlas.layerCanvas(false, layer);
    if (src === null) return -1;
    if (this._scratch === null || this._scratch.width < w || this._scratch.height < h) {
      this._scratch = makeCanvas(Math.max(w, this._scratch?.width ?? 0), Math.max(h, this._scratch?.height ?? 0));
      this._scratchCtx = this._scratch.getContext('2d') as Ctx2D;
    }
    // White coverage times the color: draw the glyph, then fill with the color where it has ink.
    const s = this._scratchCtx!;
    s.globalCompositeOperation = 'copy';
    s.drawImage(src, tx, ty, w, h, 0, 0, w, h);
    s.globalCompositeOperation = 'source-in';
    s.fillStyle = css(fg);
    s.fillRect(0, 0, w, h);
    s.globalCompositeOperation = 'source-over';
    const slot = this._count++;
    if (slot === this._x.length) this._grow();
    this._x[slot] = this._shelfX;
    this._y[slot] = this._shelfY;
    this._p[slot] = this._page;
    const ctx = this._ctxs[this._page]!;
    ctx.clearRect(this._shelfX, this._shelfY, w, h);
    ctx.drawImage(this._scratch, 0, 0, w, h, this._shelfX, this._shelfY, w, h);
    this._shelfX += w;
    this._slots.set(key, slot);
    return slot;
  }

  /** @cold */
  private _grow(): void {
    const n = this._x.length * 2;
    const x = new Uint16Array(n);
    x.set(this._x);
    this._x = x;
    const y = new Uint16Array(n);
    y.set(this._y);
    this._y = y;
    const p = new Uint8Array(n);
    p.set(this._p);
    this._p = p;
  }
}

/** One Surface's row bitmaps (one lineH-tall band per row slot) and what they were drawn with. */
interface RowCache {
  /** Row slots whose glyphs changed since they were last drawn. */
  dirty: Uint8Array;
  canvas: AnyCanvas;
  ctx: Ctx2D;
  width: number;
  lineH: number;
  leftCol: number;
  fracX: number;
  generation: number;
  atlas: GlyphAtlas | null;
  textX: number;
  textW: number;
  gutterX: number;
}

export interface Canvas2DDeviceOptions {
  /** One Device for many editors: atlases and tinted glyphs are shared. Defaults to false. */
  shared?: boolean;
  /** CPU budget per frame across this Device's Surfaces, in shared mode. Default 6 ms. */
  budgetMs?: number;
  /** Glyph atlas page cap (default 4 private, 8 shared). */
  maxAtlasPages?: number;
  /** Surfaces per shared Device (default 64), as for `GpuDevice`. */
  maxSurfacesPerDevice?: number;
}

export class Canvas2DDevice implements RenderDevice {
  /** Which renderer this Device is (`GpuDevice` is `'webgl2'`). */
  readonly kind = 'canvas2d' as const;
  /** No WebGL context. */
  readonly gl = null;
  readonly shared: boolean;
  budgetMs: number;
  _spent = 0;
  /** A 2D context is never lost. */
  readonly lost = false;
  frame = 0;
  readonly surfaces: Surface[] = [];
  readonly stats = { contextLosses: 0, restores: 0, programSwitches: 0, drawCalls: 0 };
  readonly maxAtlasPages: number;
  private readonly _atlases = new Map<string, GlyphAtlas>();
  private readonly _tints = new Map<GlyphAtlas, TintCache>();
  private readonly _rowCaches = new Map<Surface, RowCache>();
  private _destroyed = false;
  private _next: Canvas2DDevice | null = null;
  private readonly _options: Canvas2DDeviceOptions;

  private constructor(shared: boolean, options: Canvas2DDeviceOptions) {
    this.shared = shared;
    this._options = options;
    this.budgetMs = options.budgetMs ?? 6;
    this.maxAtlasPages = options.maxAtlasPages ?? (shared ? 8 : 4);
  }

  /** @cold A Canvas2D Device for many editors. */
  static create(options: Canvas2DDeviceOptions = {}): Canvas2DDevice {
    return new Canvas2DDevice(options.shared ?? true, options);
  }

  /** @cold The private Device of one editor. */
  static _private(options: Canvas2DDeviceOptions = {}): Canvas2DDevice {
    return new Canvas2DDevice(false, options);
  }

  /** @cold This Device, or the next one when this one has `maxSurfacesPerDevice` Surfaces. */
  _room(): Canvas2DDevice {
    if (!this.shared || this.surfaces.length < (this._options.maxSurfacesPerDevice ?? 64)) return this;
    if (this._next === null || this._next._destroyed) this._next = new Canvas2DDevice(true, this._options);
    return this._next._room();
  }

  get surfaceCount(): number {
    return this.surfaces.length;
  }

  /** @cold The shared CPU-mode atlas for a font configuration, refcounted by Surface. */
  acquireAtlas(font: AtlasFont): GlyphAtlas {
    const key = `${font.family}|${font.sizePx}|${font.cellW}x${font.lineH}|${font.baseline}`;
    let atlas = this._atlases.get(key);
    if (!atlas) {
      const cpu = new CpuAtlas(key, font, this.maxAtlasPages);
      atlas = cpu;
      this._atlases.set(key, cpu);
      this._tints.set(cpu, new TintCache(cpu));
    }
    atlas.refs++;
    return atlas;
  }

  /** @cold */
  releaseAtlas(atlas: GlyphAtlas): void {
    if (--atlas.refs > 0) return;
    this._atlases.delete(atlas.key);
    this._tints.delete(atlas);
  }

  /** @cold */
  _attach(surface: Surface): void {
    this.surfaces.push(surface);
  }

  /** @cold */
  _detach(surface: Surface): void {
    this._rowCaches.delete(surface);
    const i = this.surfaces.indexOf(surface);
    if (i >= 0) this.surfaces.splice(i, 1);
    if (this.surfaces.length === 0) this.destroy();
  }

  /** @cold */
  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._atlases.clear();
    this._tints.clear();
  }

  /** @hot Plugin passes don't run here; nothing to invalidate. */
  _invalidateState(): void {}

  /**
   * @hot Renders one Surface into its own canvas (stage 7). Each row slot's glyphs are drawn once
   * into a row bitmap (transparent, the canvas's width) and blitted each frame, so scrolling and
   * selection changes cost one drawImage per visible row; a row is redrawn when its instances
   * change or horizontal scroll, the atlas or the geometry do.
   */
  render(surface: Surface): void {
    const ctx = surface.ctx2d;
    if (ctx === null) return;
    const counters = surface.counters;
    const atlas = surface.atlas;
    const lineH = atlas.font.lineH;
    const rc = this._rowCache(surface, lineH);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = css(surface.background | 255);
    ctx.fillRect(0, 0, surface.width, surface.height);
    const tx = surface.textX;
    const ty = surface.textY;
    const tw = surface.textW;
    const th = surface.textH;
    ctx.save();
    ctx.beginPath();
    ctx.rect(tx, ty, tw, th);
    ctx.clip();
    this._rects(ctx, surface, 0, surface.underRects);
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, ty, surface.width, th);
    ctx.clip();
    const rows = surface.rows;
    const dirty = rc.dirty;
    const cap = rows.capacity;
    const w = surface.width;
    let draws = 0;
    for (let s = 0; s < cap; s++) {
      const line = rows.line[s]!;
      if (line < 0) continue;
      const y = ty + (line - surface.topLine) * lineH - surface.fracY;
      if (y >= ty + th || y + lineH <= ty) continue;
      if (dirty[s] !== 0) dirty[s] = this._drawRow(rc, surface, s) ? 0 : 1;
      ctx.drawImage(rc.canvas, 0, s * lineH, w, lineH, 0, y, w, lineH);
      draws++;
    }
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(tx, ty, tw, th);
    ctx.clip();
    this._rects(ctx, surface, surface.underRects, surface.textRects);
    ctx.restore();
    const overEnd = surface.underRects + surface.textRects;
    this._rects(ctx, surface, overEnd, surface.rectCount - overEnd);
    counters[C_DRAW_CALLS] = counters[C_DRAW_CALLS]! + draws;
    this.stats.drawCalls = counters[C_DRAW_CALLS]!;
  }

  /** @hot The Surface's row bitmaps, reallocated and invalidated when what they depend on changes. */
  private _rowCache(surface: Surface, lineH: number): RowCache {
    let rc = this._rowCaches.get(surface);
    if (rc === undefined) rc = this._newRowCache(surface);
    this._collectDirty(rc, surface);
    const atlas = surface.atlas;
    const h = surface.rows.capacity * lineH;
    if (rc.canvas.width !== surface.width || rc.canvas.height < h) {
      rc.canvas.width = surface.width;
      if (rc.canvas.height < h) rc.canvas.height = h;
      rc.width = -1;
    }
    if (
      rc.width !== surface.width ||
      rc.lineH !== lineH ||
      rc.leftCol !== surface.leftCol ||
      rc.fracX !== surface.fracX ||
      rc.generation !== atlas.generation ||
      rc.atlas !== atlas ||
      rc.textX !== surface.textX ||
      rc.textW !== surface.textW ||
      rc.gutterX !== surface.gutterX
    ) {
      rc.width = surface.width;
      rc.lineH = lineH;
      rc.leftCol = surface.leftCol;
      rc.fracX = surface.fracX;
      rc.generation = atlas.generation;
      rc.atlas = atlas;
      rc.textX = surface.textX;
      rc.textW = surface.textW;
      rc.gutterX = surface.gutterX;
      rc.dirty.fill(1);
    }
    return rc;
  }

  /**
   * @hot What the GL path learns from uploading: row slots that were reassigned (their texel
   * changed) and instance runs that changed, mapped to their row slots through the cell stream.
   */
  private _collectDirty(rc: RowCache, surface: Surface): void {
    const rows = surface.rows;
    const st = surface.streams;
    if (rc.dirty.length < rows.capacity) this._growDirty(rc, rows.capacity);
    const dirty = rc.dirty;
    for (let s = 0; s < rows.capacity; s++) {
      if ((rows.flags[s]! & ROW_TEXEL_DIRTY) === 0) continue;
      rows.flags[s] = rows.flags[s]! & ~ROW_TEXEL_DIRTY;
      dirty[s] = 1;
    }
    if (st.resized) {
      dirty.fill(1);
      st.resized = false;
    }
    const cells = st.cell;
    for (let k = 0; k < STREAM_COUNT; k++) {
      if (!st.hasDirty(k)) continue;
      const n = st.mergeRuns(k);
      for (let r = 0; r < n; r++) {
        const b = st.merged[r * 2 + 1]!;
        for (let i = st.merged[r * 2]!; i < b; i++) {
          const slot = cells[i]! >>> 16;
          if (slot < dirty.length) dirty[slot] = 1;
        }
      }
    }
  }

  /** @cold */
  private _growDirty(rc: RowCache, n: number): void {
    const d = new Uint8Array(n);
    d.set(rc.dirty);
    d.fill(1, rc.dirty.length);
    rc.dirty = d;
  }

  /** @cold */
  private _newRowCache(surface: Surface): RowCache {
    const canvas = makeCanvas(surface.width, Math.max(1, surface.rows.capacity * surface.atlas.font.lineH));
    const rc: RowCache = {
      dirty: new Uint8Array(0),
      canvas,
      ctx: canvas.getContext('2d') as Ctx2D,
      width: -1,
      lineH: 0,
      leftCol: 0,
      fracX: 0,
      generation: -1,
      atlas: null,
      textX: 0,
      textW: 0,
      gutterX: 0,
    };
    this._rowCaches.set(surface, rc);
    return rc;
  }

  /** @hot Redraws row slot `s`'s bitmap. False when a glyph wasn't rasterized yet (draw it again next frame). */
  private _drawRow(rc: RowCache, surface: Surface, s: number): boolean {
    const ctx = rc.ctx;
    const lineH = rc.lineH;
    const y = s * lineH;
    ctx.clearRect(0, y, rc.width, lineH);
    const rows = surface.rows;
    const start = rows.instStart[s]!;
    if (start < 0) return true;
    const end = start + rows.instCount[s]!;
    ctx.save();
    ctx.beginPath();
    ctx.rect(surface.textX, y, surface.textW, lineH);
    ctx.clip();
    let done = this._glyphs(ctx, surface, start, end, y, false);
    ctx.restore();
    if (surface.gutterX >= 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, y, surface.textX, lineH);
      ctx.clip();
      done = this._glyphs(ctx, surface, start, end, y, true) && done;
      ctx.restore();
    }
    return done;
  }

  /** @hot */
  private _rects(ctx: Ctx2D, surface: Surface, first: number, count: number): void {
    const r = surface.rects;
    const bits = surface.rectBits;
    for (let i = first; i < first + count; i++) {
      const o = i * RECT_FLOATS;
      const c = bits[o + 4]!;
      if ((c & 255) === 0) continue;
      ctx.fillStyle = css(c);
      ctx.fillRect(r[o]!, r[o + 1]!, r[o + 2]!, r[o + 3]!);
    }
  }

  /**
   * @hot Draws instances `[start, end)` of one row slot at `y` (text or gutter ones), placed as
   * the GL vertex shader places them. False when one of them wasn't rasterized yet.
   */
  private _glyphs(ctx: Ctx2D, surface: Surface, start: number, end: number, y: number, gutter: boolean): boolean {
    const tint = this._tints.get(surface.atlas);
    if (tint === undefined) return true;
    const atlas = tint.atlas;
    if (tint.generation !== atlas.generation) {
      tint.clear();
      tint.generation = atlas.generation;
    }
    const st = surface.streams;
    const cells = st.cell;
    const glyphs = st.glyph;
    const fgs = st.fg;
    const colBase = surface.rows.colBase;
    const table = atlas.table;
    const f = atlas.font;
    const pad = atlas.pad;
    const cellW = f.cellW;
    const lineH = f.lineH;
    const ox = gutter ? surface.gutterX : surface.textX;
    const fracX = gutter ? 0 : surface.fracX;
    let done = true;
    for (let i = start; i < end; i++) {
      const g = glyphs[i]!;
      if (g === 0) continue;
      if (!atlas.isRasterized(g)) {
        done = false;
        continue;
      }
      const cell = cells[i]!;
      if (((cell & 0x8000) !== 0) !== gutter) continue;
      const col = gutter ? cell & 0x7fff : colBase[cell >>> 16]! + (cell & 0x7fff) - surface.leftCol;
      const x = ox + col * cellW - fracX - pad;
      const t = g * 4;
      const w = (table[t + 3]! & 3) * cellW + 2 * pad;
      if (x >= surface.width || x + w <= 0) continue;
      const fg = fgs[i]!;
      if (((table[t + 3]! >> 8) & GLYPH_COLOR) !== 0) {
        const src = atlas.layerCanvas(true, table[t + 2]!);
        if (src === null) continue;
        ctx.globalAlpha = (fg & 255) / 255;
        ctx.drawImage(src, table[t]!, table[t + 1]!, w, lineH, x, y, w, lineH);
        ctx.globalAlpha = 1;
      } else if (tint.lookup(g, fg, table[t]!, table[t + 1]!, table[t + 2]!, w, lineH)) {
        ctx.drawImage(tint.canvas!, tint.x, tint.y, w, lineH, x, y, w, lineH);
      }
    }
    return done;
  }
}
