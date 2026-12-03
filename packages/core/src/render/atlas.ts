import { INFO_CELLS, INFO_COLOR, INFO_INVISIBLE } from '../layout/grid.js';
import { frameClock } from '../frame/clock.js';

// Bitmap glyph atlas at exact size (plan §6.2), in four styles (§6.1): regular, bold, italic and
// bold-italic, each a separate glyph keyed by (cluster, style). A font without a bold or italic face
// gets the browser's synthetic one; a styled glyph wider than its cells is squeezed into them, and
// italic overhang draws into the slot padding (half a cell on each side), which the quad covers. Glyphs are rasterized with Canvas2D
// fillText at device pixel size into a strip canvas the height of one shelf and uploaded with
// texSubImage3D straight from it (no readback). Monochrome glyphs go to R8 coverage pages and color
// emoji to RGBA8 pages, both TEXTURE_2D_ARRAYs, packed by a shelf allocator in cell-aligned slots.
//
// The glyph table is struct-of-arrays and mirrored into an RGBA16UI texture for the shader (§3.2).
// Lookup never builds strings: printable ASCII through an Int32Array, other single code points
// through a Map keyed by number, and multi-code-point clusters through a hash of their code units,
// verified against the stored cluster text.
//
// A glyph gets its table entry and atlas slot when first seen (frame stage 4) and is rasterized in
// stage 5 under a per-frame cap; until then its slot is blank. When the page cap is reached the
// atlas resets and every Surface using it lays out again (LRU eviction is later work).

export const GLYPH_COLOR = 1;
/** Glyph styles (bits): bold 1, italic 2. */
export const GLYPH_BOLD = 1;
export const GLYPH_ITALIC = 2;
const TABLE_WIDTH = 1024;
const MONO_PAGE = 2048;
const COLOR_PAGE = 1024;


export interface AtlasFont {
  /** CSS font stack. */
  readonly family: string;
  /** Font size in device px. */
  readonly sizePx: number;
  readonly cellW: number;
  readonly lineH: number;
  /** Baseline from the top of the line box, device px. */
  readonly baseline: number;
}

interface Page {
  tex: WebGLTexture | null;
  size: number;
  layers: number;
  layer: number;
  shelfY: number;
  x: number;
  canvas: OffscreenCanvas | HTMLCanvasElement | null;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  /** Style whose font the strip context has. */
  font: number;
  /** Shelf whose strip the canvas currently holds (layer * size + shelfY), or -1. */
  strip: number;
  dirtyX0: number;
  dirtyX1: number;
  format: number;
  internal: number;
}

/** @cold */
function makeCanvas(w: number, h: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** @cold */
function newPage(size: number, format: number, internal: number): Page {
  return { tex: null, size, layers: 0, layer: 0, shelfY: 0, x: 0, canvas: null, ctx: null, font: 0, strip: -1, dirtyX0: 0, dirtyX1: 0, format, internal };
}

export class GlyphAtlas {
  readonly key: string;
  readonly font: AtlasFont;
  readonly pad: number;
  /** Surfaces using this atlas. */
  refs = 0;
  /** Bumped on every reset; Surfaces lay out again when it changes. */
  generation = 0;
  /** The page cap was hit this frame; the atlas resets after the frame. */
  overflow = false;
  maxPages: number;

  /** Glyph table (index 0 is the empty glyph). */
  count = 1;
  private _x = new Uint16Array(256);
  private _y = new Uint16Array(256);
  private _page = new Uint8Array(256);
  private _cells = new Uint8Array(256);
  private _flags = new Uint8Array(256);
  private _info = new Uint8Array(256);
  private _cp = new Uint32Array(256);
  private _style = new Uint8Array(256);
  private _text: (string | null)[] = [null];
  private _next = new Int32Array(256);
  /** Printable ASCII by style * 128 + code point. */
  private readonly _ascii = new Int32Array(512).fill(-1);
  /** CSS font strings by style. */
  protected readonly _fonts: readonly string[];
  private readonly _byCp = new Map<number, number>();
  private readonly _byHash = new Map<number, number>();

  /** Rasterization queue (glyph indices in allocation order). */
  private _queue = new Int32Array(256);
  private _qHead = 0;
  private _qTail = 0;

  /** RGBA16UI mirror of the glyph table; rows [dirtyFrom, dirtyTo) of glyph indices need upload. */
  /**
   * The glyph table, four Uint16 per glyph: atlas x, y, page layer, and cells | flags << 8
   * (GLYPH_COLOR), mirrored into an RGBA16UI texture. Read-only outside the atlas.
   */
  table = new Uint16Array(TABLE_WIDTH * 4);
  private _tableRows = 1;
  private _tableTex: WebGLTexture | null = null;
  private _tableTexRows = 0;
  private _dirtyFrom = 0x3fffffff;
  private _dirtyTo = 0;

  private readonly _mono: Page;
  private readonly _color: Page;
  private _gl: WebGL2RenderingContext | null = null;
  private _fb: WebGLFramebuffer | null = null;

  /** Top of the slot being rasterized in the canvas `_target` returned (0 in a strip). */
  protected _oy = 0;

  constructor(key: string, font: AtlasFont, maxPages = 4, pageSize = 0) {
    this.key = key;
    this.font = font;
    this.pad = Math.ceil(font.cellW / 2);
    const base = `${font.sizePx}px ${font.family}`;
    this._fonts = [base, `bold ${base}`, `italic ${base}`, `italic bold ${base}`];
    this.maxPages = maxPages;
    this._mono = newPage(pageSize || MONO_PAGE, 0x1903 /* RED */, 0x8229 /* R8 */);
    this._color = newPage(pageSize || COLOR_PAGE, 0x1908 /* RGBA */, 0x8058 /* RGBA8 */);
  }


  get monoTexture(): WebGLTexture | null {
    return this._mono.tex;
  }

  get colorTexture(): WebGLTexture | null {
    return this._color.tex;
  }

  get tableTexture(): WebGLTexture | null {
    return this._tableTex;
  }

  /** @hot False while glyph `g` waits in the rasterization queue (its slot is still blank). */
  isRasterized(g: number): boolean {
    // The queue is in allocation order, so everything before its head is done.
    return this._qHead === this._qTail || g < this._queue[this._qHead]!;
  }

  /** Glyphs waiting for rasterization. */
  get pending(): number {
    return this._qTail - this._qHead;
  }

  /** @cold Creates GPU resources on `gl` (again after a context restore). */
  attach(gl: WebGL2RenderingContext): void {
    this._gl = gl;
    this._mono.tex = null;
    this._color.tex = null;
    this._mono.layers = 0;
    this._color.layers = 0;
    this._tableTex = null;
    this._tableTexRows = 0;
    this._fb = gl.createFramebuffer();
    this.reset();
    this._ensureLayers(this._mono, 1);
  }

  /** @cold */
  detach(): void {
    const gl = this._gl;
    if (gl && !gl.isContextLost()) {
      if (this._mono.tex) gl.deleteTexture(this._mono.tex);
      if (this._color.tex) gl.deleteTexture(this._color.tex);
      if (this._tableTex) gl.deleteTexture(this._tableTex);
      if (this._fb) gl.deleteFramebuffer(this._fb);
    }
    this._gl = null;
  }

  /** @hot Forgets every glyph (page cap reached, or a context restore). */
  reset(): void {
    this.count = 1;
    this._ascii.fill(-1);
    this._byCp.clear();
    this._byHash.clear();
    this._text.length = 1;
    this._qHead = this._qTail = 0;
    for (let p = 0; p < 2; p++) {
      const page = p === 0 ? this._mono : this._color;
      page.layer = 0;
      page.shelfY = 0;
      page.x = 0;
      page.strip = -1;
      page.dirtyX1 = 0;
    }
    this.table.fill(0, 0, 4);
    this._dirtyFrom = 0;
    this._dirtyTo = 1;
    this.overflow = false;
    this.generation++;
  }

  /**
   * @hot Glyph for a cluster of one code point with layout info bits (see layout/grid), in `style`
   * (GLYPH_BOLD | GLYPH_ITALIC). Placeholders and color emoji have one style.
   */
  glyphCp(cp: number, info: number, style = 0): number {
    if ((info & (INFO_INVISIBLE | INFO_COLOR)) !== 0) style = 0;
    if (cp < 128 && (info & INFO_INVISIBLE) === 0) {
      const a = (style << 7) | cp;
      const g = this._ascii[a]!;
      if (g >= 0) return g;
      const n = this._alloc(cp, info, null, style);
      if (n > 0) this._ascii[a] = n;
      return n;
    }
    // Keys stay below 2^26: code points < 0x110000, color offset 0x200000, times 4 styles.
    const key = (info & INFO_INVISIBLE) !== 0 ? -cp - 1 : ((info & INFO_COLOR) !== 0 ? cp + 0x200000 : cp) * 4 + style;
    const g = this._byCp.get(key);
    if (g !== undefined) return g;
    const n = this._alloc(cp, info, null, style);
    if (n > 0) this._byCp.set(key, n);
    return n;
  }

  /** @hot Glyph for a multi-code-point cluster held in `units[start, start + len)`. */
  glyphUnits(units: Uint16Array, start: number, len: number, info: number, style = 0): number {
    if ((info & INFO_COLOR) !== 0) style = 0;
    let h = 0x811c9dc5 ^ (info & INFO_COLOR) ^ (style << 8);
    for (let i = 0; i < len; i++) h = Math.imul(h ^ units[start + i]!, 0x01000193);
    h >>>= 0;
    const first = this._byHash.get(h);
    let g = first === undefined ? 0 : first;
    while (g > 0) {
      const t = this._text[g]!;
      if (t.length === len && (this._info[g]! & INFO_COLOR) === (info & INFO_COLOR) && this._style[g] === style) {
        let same = true;
        for (let i = 0; i < len; i++) {
          if (t.charCodeAt(i) !== units[start + i]) {
            same = false;
            break;
          }
        }
        if (same) return g;
      }
      g = this._next[g]!;
    }
    let text = '';
    // mem-allow: the cluster string is built once, when the glyph is first seen
    for (let i = 0; i < len; i++) text += String.fromCharCode(units[start + i]!);
    const n = this._alloc(units[start]!, info, text, style);
    if (n > 0) {
      this._next[n] = first === undefined ? 0 : first;
      this._byHash.set(h, n);
    }
    return n;
  }

  /** @hot Reserves a table entry and atlas slot; returns 0 when the page cap is reached. */
  private _alloc(cp: number, info: number, text: string | null, style: number): number {
    const color = (info & INFO_COLOR) !== 0;
    const cells = info & INFO_CELLS;
    const page = color ? this._color : this._mono;
    const slotW = cells * this.font.cellW + 2 * this.pad;
    const slotH = this.font.lineH;
    if (page.x + slotW > page.size) {
      page.x = 0;
      page.shelfY += slotH;
    }
    if (page.shelfY + slotH > page.size) {
      page.shelfY = 0;
      page.layer++;
    }
    if (page.layer >= this.maxPages) {
      this.overflow = true;
      page.layer = this.maxPages - 1;
      return 0;
    }
    const g = this.count;
    if (g === this._x.length) this._grow();
    this.count++;
    this._x[g] = page.x;
    this._y[g] = page.shelfY;
    this._page[g] = page.layer;
    this._cells[g] = cells;
    this._flags[g] = color ? GLYPH_COLOR : 0;
    this._info[g] = info;
    this._cp[g] = cp;
    this._style[g] = style;
    this._next[g] = 0;
    this._text[g] = text;
    page.x += slotW;
    const t = g * 4;
    if (t + 4 > this.table.length) this._growTable();
    this.table[t] = this._x[g]!;
    this.table[t + 1] = this._y[g]!;
    this.table[t + 2] = page.layer;
    this.table[t + 3] = cells | (this._flags[g]! << 8);
    if (g < this._dirtyFrom) this._dirtyFrom = g;
    if (g + 1 > this._dirtyTo) this._dirtyTo = g + 1;
    if (this._qTail === this._queue.length) this._growQueue();
    this._queue[this._qTail++] = g;
    return g;
  }

  /**
   * @hot Stage 5: rasterizes queued glyphs until `maxGlyphs` are done or `budgetMs` has passed.
   * Returns the number rasterized; the rest spill to the next frame.
   */
  rasterize(maxGlyphs: number, budgetMs: number): number {
    let n = 0;
    if (this._qHead === this._qTail) return 0;
    const deadline = frameClock() + budgetMs;
    while (this._qHead < this._qTail && n < maxGlyphs) {
      if (n > 0 && frameClock() > deadline) break;
      const g = this._queue[this._qHead++]!;
      this._raster(g);
      n++;
    }
    if (this._qHead === this._qTail) this._qHead = this._qTail = 0;
    return n;
  }

  /** @hot */
  private _raster(g: number): void {
    const color = (this._flags[g]! & GLYPH_COLOR) !== 0;
    const page = color ? this._color : this._mono;
    const f = this.font;
    const ctx = this._target(color, this._page[g]!, this._y[g]!, this._style[g]!);
    const oy = this._oy;
    const x = this._x[g]!;
    const cells = this._cells[g]!;
    const w = cells * f.cellW;
    ctx.clearRect(x, oy, w + 2 * this.pad, f.lineH);
    const info = this._info[g]!;
    if ((info & INFO_INVISIBLE) !== 0) {
      this._placeholder(ctx, this._cp[g]!, x + this.pad, w, oy);
    } else {
      // mem-allow: the glyph string is built once, when the glyph is first rasterized
      const text = this._text[g] ?? String.fromCodePoint(this._cp[g]!);
      // mem-allow: TextMetrics once per glyph, to fit fallback glyphs into their cells
      const adv = ctx.measureText(text).width;
      if (adv > w + 0.5) {
        ctx.save();
        ctx.translate(x + this.pad, oy);
        ctx.scale(w / adv, 1);
        ctx.fillText(text, 0, f.baseline);
        ctx.restore();
      } else {
        const dx = cells === 2 ? Math.round((w - adv) / 2) : 0;
        ctx.fillText(text, x + this.pad + dx, oy + f.baseline);
      }
    }
    if (page.strip < 0) return;
    if (x < page.dirtyX0) page.dirtyX0 = x;
    const x1 = x + w + 2 * this.pad;
    if (x1 > page.dirtyX1) page.dirtyX1 = x1;
  }

  /**
   * @hot The canvas a glyph at (`layer`, shelf `y`) of a page is drawn into, with its font set to
   * `style`, and `_oy` set to the slot's top in it: the page's one-shelf strip, which is uploaded
   * when the next glyph moves to another shelf. The Canvas2D renderer's atlas keeps whole layers.
   */
  protected _target(color: boolean, layer: number, y: number, style: number): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D {
    const page = color ? this._color : this._mono;
    const strip = layer * page.size + y;
    if (page.strip !== strip) {
      this._flushStrip(page);
      if (page.canvas === null) this._makeStrip(page);
      page.ctx!.clearRect(0, 0, page.size, this.font.lineH);
      page.strip = strip;
      page.dirtyX0 = page.size;
      page.dirtyX1 = 0;
    }
    const ctx = page.ctx!;
    if (page.font !== style) {
      ctx.font = this._fonts[style]!;
      page.font = style;
    }
    this._oy = 0;
    return ctx;
  }

  /** @hot Draws a hex-code box for a control or invisible character. */
  private _placeholder(ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D, cp: number, x: number, w: number, oy: number): void {
    const f = this.font;
    const top = oy + Math.round((f.lineH - f.sizePx) / 2);
    const h = Math.max(4, Math.round(f.sizePx));
    ctx.fillRect(x + 1, top, w - 2, 1);
    ctx.fillRect(x + 1, top + h - 1, w - 2, 1);
    ctx.fillRect(x + 1, top, 1, h);
    ctx.fillRect(x + w - 2, top, 1, h);
    const digits = cp < 0x100 ? 2 : cp < 0x10000 ? 4 : 6;
    const perRow = digits === 2 ? 2 : digits === 4 ? 2 : 3;
    const rows = digits / perRow;
    const dw = (w - 4) / perRow;
    const dh = (h - 4) / rows;
    for (let i = 0; i < digits; i++) {
      const nibble = (cp >> ((digits - 1 - i) * 4)) & 15;
      this._hexDigit(ctx, nibble, x + 2 + (i % perRow) * dw, top + 2 + Math.floor(i / perRow) * dh, dw, dh);
    }
  }

  /** @hot A 3×5 pixel-font hex digit scaled into (w × h). */
  private _hexDigit(ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D, d: number, x: number, y: number, w: number, h: number): void {
    const bits = HEX_FONT[d]!;
    const pw = w / 3;
    const ph = h / 5;
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 3; c++) {
        if ((bits >> (14 - r * 3 - c)) & 1) ctx.fillRect(Math.round(x + c * pw), Math.round(y + r * ph), Math.max(1, Math.round(pw)), Math.max(1, Math.round(ph)));
      }
    }
  }

  /** @cold */
  private _makeStrip(page: Page): void {
    page.canvas = makeCanvas(page.size, this.font.lineH);
    const ctx = page.canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
    ctx.font = this._fonts[0]!;
    page.font = 0;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#fff';
    page.ctx = ctx;
  }

  /** @hot Uploads the touched part of a page's strip. Returns bytes uploaded. */
  private _flushStrip(page: Page): number {
    if (page.strip < 0 || page.dirtyX1 <= page.dirtyX0) return 0;
    const gl = this._gl;
    if (gl === null) return 0;
    const layer = Math.floor(page.strip / page.size) | 0;
    const y = page.strip - layer * page.size;
    this._ensureLayers(page, layer + 1);
    const w = page.dirtyX1 - page.dirtyX0;
    const h = this.font.lineH;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, page.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, page.dirtyX0);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, page.dirtyX0, y, layer, w, h, 1, page.format, gl.UNSIGNED_BYTE, page.canvas!);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    page.dirtyX0 = page.size;
    page.dirtyX1 = 0;
    this._uploaded += w * h * (page === this._color ? 4 : 1);
    return w * h;
  }

  private _uploaded = 0;
  private _tableUploaded = 0;

  /**
   * @hot Stage 6: uploads rasterized strips and new glyph table rows. Writes bytes uploaded to
   * `uploadOut[0]` (atlas) and `uploadOut[1]` (glyph table).
   */
  upload(uploadOut: Float64Array): void {
    this._flushStrip(this._mono);
    this._flushStrip(this._color);
    // Strips stay in their canvases: the next glyph on the same shelf redraws only its own slot.
    const gl = this._gl;
    if (gl !== null && this._dirtyTo > this._dirtyFrom) {
      const rowsNeeded = this._tableRows;
      if (this._tableTex === null || this._tableTexRows < rowsNeeded) {
        if (this._tableTex) gl.deleteTexture(this._tableTex);
        this._tableTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this._tableTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16UI, TABLE_WIDTH, rowsNeeded);
        this._tableTexRows = rowsNeeded;
        this._dirtyFrom = 0;
        this._dirtyTo = this.count;
      }
      const r0 = Math.floor(this._dirtyFrom / TABLE_WIDTH) | 0;
      const r1 = (Math.floor((this._dirtyTo - 1) / TABLE_WIDTH) + 1) | 0;
      gl.bindTexture(gl.TEXTURE_2D, this._tableTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r0, TABLE_WIDTH, r1 - r0, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, this.table, r0 * TABLE_WIDTH * 4);
      this._tableUploaded += (r1 - r0) * TABLE_WIDTH * 8;
      this._dirtyFrom = 0x3fffffff;
      this._dirtyTo = 0;
    }
    uploadOut[0] = this._uploaded;
    uploadOut[1] = this._tableUploaded;
    this._uploaded = 0;
    this._tableUploaded = 0;
  }

  /** @hot Makes sure the page texture has at least `layers` layers (grows by copying). */
  private _ensureLayers(page: Page, layers: number): void {
    if (page.layers >= layers && page.tex !== null) return;
    const gl = this._gl!;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, page.internal, page.size, page.size, layers);
    if (page.tex !== null) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this._fb);
      for (let l = 0; l < page.layers; l++) {
        gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, page.tex, 0, l);
        gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, l, 0, 0, page.size, page.size);
      }
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.deleteTexture(page.tex);
    }
    page.tex = tex;
    page.layers = layers;
  }

  /** @cold Makes sure both page textures exist (the color page is created on first use). */
  ensureTextures(): void {
    if (this._color.tex === null) this._ensureLayers(this._color, 1);
  }

  /** @cold */
  private _grow(): void {
    const n = this._x.length * 2;
    const g16 = (a: Uint16Array): Uint16Array<ArrayBuffer> => {
      const b = new Uint16Array(n);
      b.set(a);
      return b;
    };
    const g8 = (a: Uint8Array): Uint8Array<ArrayBuffer> => {
      const b = new Uint8Array(n);
      b.set(a);
      return b;
    };
    this._x = g16(this._x);
    this._y = g16(this._y);
    this._page = g8(this._page);
    this._cells = g8(this._cells);
    this._flags = g8(this._flags);
    this._info = g8(this._info);
    this._style = g8(this._style);
    const cp = new Uint32Array(n);
    cp.set(this._cp);
    this._cp = cp;
    const next = new Int32Array(n);
    next.set(this._next);
    this._next = next;
  }

  /** @cold */
  private _growTable(): void {
    this._tableRows++;
    const t = new Uint16Array(this._tableRows * TABLE_WIDTH * 4);
    t.set(this.table);
    this.table = t;
  }

  /** @cold */
  private _growQueue(): void {
    const q = new Int32Array(this._queue.length * 2);
    q.set(this._queue);
    this._queue = q;
  }
}

/** 3×5 bitmaps of the hex digits 0–F, rows top to bottom, 3 bits per row. */
const HEX_FONT = new Uint16Array([
  0b111101101101111, 0b010110010010111, 0b111001111100111, 0b111001111001111, 0b101101111001001, 0b111100111001111, 0b111100111101111, 0b111001001010010,
  0b111101111101111, 0b111101111001111, 0b010101111101101, 0b110101110101110, 0b011100100100011, 0b110101101101110, 0b111100110100111, 0b111100110100100,
]);
