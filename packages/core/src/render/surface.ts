import { C_UPLOAD_CELL, C_UPLOAD_RECTS, C_UPLOAD_ROWS } from '../frame/stats.js';

// Upload counters follow stream order: C_UPLOAD_CELL + stream.
import { ROW_TEXEL_DIRTY, RowTable } from '../layout/row-table.js';
import type { AtlasFont, GlyphAtlas } from './atlas.js';
import type { RenderDevice } from './renderer.js';
import type { FrameGraph } from '../gpu/graph.js';
import { InstanceStreams, STREAM_CELL, STREAM_COUNT, STREAM_GLYPH } from './instances.js';

// Surface (plan §7.6.1): what one editor owns on a Device. Its visible canvas, size and DPR, the
// row-slot table, instance streams (GPU buffers allocated through the Device, owned here), its own
// VAOs, the row-offset texture, rectangles (scrollbars) and the per-frame uniforms (FrameInfo).

const ROW_TEX_WIDTH = 1024;
/** Floats per rectangle: x, y, w, h, color (as Uint32 bits). */
export const RECT_FLOATS = 5;

export class Surface {
  readonly device: RenderDevice;
  /** The editor's visible canvas. */
  readonly canvas: HTMLCanvasElement;
  /** 2D context of the visible canvas: shared 'copy' mode presents into it, and the Canvas2D renderer draws into it. */
  readonly ctx2d: CanvasRenderingContext2D | null;
  atlas: GlyphAtlas;
  /** Atlas generation the rows were built against. */
  atlasGeneration = -1;
  readonly rows = new RowTable(128);
  readonly streams = new InstanceStreams(8192);
  /** Per-frame counters of the owning view's stats (set by the view). */
  counters: Float64Array;

  /** Device px size of the canvas backing store. */
  width = 1;
  height = 1;
  dpr = 1;
  /** Text area in device px. */
  textX = 0;
  textY = 0;
  /** Gutter text origin in device px; the gutter area is `[0, textX)`, empty when `gutterX < 0`. */
  gutterX = -1;
  textW = 1;
  textH = 1;
  /** FrameInfo uniforms: first line and column at the text origin, and the sub-cell scroll. */
  topLine = 0;
  leftCol = 0;
  fracX = 0;
  fracY = 0;
  gamma = 1;
  background = 0xffffffff;

  glyphVao: WebGLVertexArrayObject | null = null;
  rectVao: WebGLVertexArrayObject | null = null;
  rowTexture: WebGLTexture | null = null;
  private _buffers: (WebGLBuffer | null)[] = [null, null, null];
  private _rectBuffer: WebGLBuffer | null = null;
  private _rowTexRows = 0;
  private _rowData = new Int32Array(ROW_TEX_WIDTH * 2);
  private _rowsDirtyFrom = 0x3fffffff;
  private _rowsDirtyTo = 0;
  private _uploadedCapacity = 0;

  rects = new Float32Array(16 * RECT_FLOATS);
  rectBits: Uint32Array;
  /**
   * Rectangles in draw order: `[0, underRects)` under the text (selection), then `textRects` over
   * it (caret, composition underline), both clipped to the text area; the rest (scrollbars) last,
   * over the whole canvas.
   */
  rectCount = 0;
  underRects = 0;
  textRects = 0;
  rectsDirty = true;
  private _rectCapacity = 0;
  /** Set on context restore: the view re-lays-out everything. */
  restored = false;
  /** The frame graph of plugin passes (§7.5), set by the view while its configuration has any. */
  graph: FrameGraph | null = null;
  /** Called after a context restore, so the owner can schedule a full frame. */
  onRestored: (() => void) | null = null;
  /** Asks the owner for a full redraw (overlay presentation after page layout changes). */
  onInvalidate: (() => void) | null = null;
  /** Called when the Device's context is lost. */
  onLost: (() => void) | null = null;

  constructor(device: RenderDevice, canvas: HTMLCanvasElement, font: AtlasFont, counters: Float64Array) {
    this.device = device;
    this.canvas = canvas;
    this.counters = counters;
    this.ctx2d = (device.shared && !device.overlay) || device.gl === null ? canvas.getContext('2d') : null;
    this.atlas = device.acquireAtlas(font);
    this.rectBits = new Uint32Array(this.rects.buffer);
    device._attach(this);
    this._createGpu();
  }

  /** @cold */
  private _createGpu(): void {
    const gl = this.device.gl;
    if (gl === null) return;
    this._buffers = [gl.createBuffer(), gl.createBuffer(), gl.createBuffer()];
    this.glyphVao = gl.createVertexArray();
    gl.bindVertexArray(this.glyphVao);
    for (let s = 0; s < STREAM_COUNT; s++) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this._buffers[s]!);
      gl.enableVertexAttribArray(s);
      gl.vertexAttribIPointer(s, 1, gl.UNSIGNED_INT, 0, 0);
      gl.vertexAttribDivisor(s, 1);
    }
    this._rectBuffer = gl.createBuffer();
    this.rectVao = gl.createVertexArray();
    gl.bindVertexArray(this.rectVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._rectBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, RECT_FLOATS * 4, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, RECT_FLOATS * 4, 16);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.rowTexture = null;
    this._rowTexRows = 0;
    this._uploadedCapacity = 0;
    this._rectCapacity = 0;
    this.streams.resized = true;
    this.rectsDirty = true;
  }

  /** @cold Called by the Device after a context restore. */
  _restore(): void {
    this._createGpu();
    this.streams.reset();
    this.rows.clear();
    this.rows.releasedCount = 0;
    this.rows.dropStorage();
    this.atlasGeneration = -1;
    this.restored = true;
    this.onRestored?.();
  }

  /** @cold Switches to another font configuration's atlas (zoom, DPR or font change). */
  setFont(font: AtlasFont): void {
    const next = this.device.acquireAtlas(font);
    this.device.releaseAtlas(this.atlas);
    this.atlas = next;
    this.atlasGeneration = -1;
  }

  /** @hot Marks a row slot's texel (line, first column) for upload. */
  setRowTexel(slot: number, line: number, colBase: number): void {
    const need = (slot + 1) * 2;
    if (need > this._rowData.length) this._growRowData(slot + 1);
    this._rowData[slot * 2] = line;
    this._rowData[slot * 2 + 1] = colBase;
    if (slot < this._rowsDirtyFrom) this._rowsDirtyFrom = slot;
    if (slot + 1 > this._rowsDirtyTo) this._rowsDirtyTo = slot + 1;
  }

  /** @hot Stage 6: uploads dirty instance runs, row texels and rectangles. */
  upload(): void {
    if (this.device.lost) return;
    const gl = this.device.gl;
    const st = this.streams;
    const rows = this.rows;
    const c = this.counters;
    // Row texels of released and re-assigned slots.
    // The Canvas2D renderer reads the CPU-side arrays and their dirty state itself.
    if (gl === null) return;
    for (let s = 0; s < rows.capacity; s++) {
      if ((rows.flags[s]! & ROW_TEXEL_DIRTY) === 0) continue;
      rows.flags[s] = rows.flags[s]! & ~ROW_TEXEL_DIRTY;
      if (rows.line[s]! < 0) this.setRowTexel(s, 0, -1);
      else this.setRowTexel(s, rows.line[s]!, rows.colBase[s]!);
    }
    if (st.resized || this._uploadedCapacity !== st.capacity) {
      for (let s = 0; s < STREAM_COUNT; s++) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this._buffers[s]!);
        const data = s === STREAM_CELL ? st.cell : s === STREAM_GLYPH ? st.glyph : st.fg;
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
        c[C_UPLOAD_CELL + s] = c[C_UPLOAD_CELL + s]! + data.byteLength;
      }
      st.clearDirty();
      st.resized = false;
      this._uploadedCapacity = st.capacity;
    } else {
      for (let s = 0; s < STREAM_COUNT; s++) {
        if (!st.hasDirty(s)) continue;
        const n = st.mergeRuns(s);
        const data = s === STREAM_CELL ? st.cell : s === STREAM_GLYPH ? st.glyph : st.fg;
        gl.bindBuffer(gl.ARRAY_BUFFER, this._buffers[s]!);
        for (let r = 0; r < n; r++) {
          const a = st.merged[r * 2]!;
          const b = st.merged[r * 2 + 1]!;
          gl.bufferSubData(gl.ARRAY_BUFFER, a * 4, data, a, b - a);
          c[C_UPLOAD_CELL + s] = c[C_UPLOAD_CELL + s]! + (b - a) * 4;
        }
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this._uploadRows(gl);
    if (this.rectsDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this._rectBuffer);
      const bytes = this.rectCount * RECT_FLOATS * 4;
      if (this._rectCapacity < this.rects.length) {
        gl.bufferData(gl.ARRAY_BUFFER, this.rects, gl.DYNAMIC_DRAW);
        this._rectCapacity = this.rects.length;
        c[C_UPLOAD_RECTS] = c[C_UPLOAD_RECTS]! + this.rects.byteLength;
      } else if (bytes > 0) {
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.rects, 0, this.rectCount * RECT_FLOATS);
        c[C_UPLOAD_RECTS] = c[C_UPLOAD_RECTS]! + bytes;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      this.rectsDirty = false;
    }
  }

  /** @hot */
  private _uploadRows(gl: WebGL2RenderingContext): void {
    const needRows = Math.max(1, Math.ceil(this.rows.capacity / ROW_TEX_WIDTH));
    if (this.rowTexture === null || this._rowTexRows < needRows) {
      if (this.rowTexture) gl.deleteTexture(this.rowTexture);
      if (this._rowData.length < needRows * ROW_TEX_WIDTH * 2) this._growRowData(needRows * ROW_TEX_WIDTH);
      this.rowTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.rowTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32I, ROW_TEX_WIDTH, needRows);
      this._rowTexRows = needRows;
      // Unused slots are hidden.
      for (let s = 0; s < needRows * ROW_TEX_WIDTH; s++) {
        if (s >= this.rows.capacity || this.rows.line[s]! < 0) this._rowData[s * 2 + 1] = -1;
      }
      this._rowsDirtyFrom = 0;
      this._rowsDirtyTo = needRows * ROW_TEX_WIDTH;
    }
    if (this._rowsDirtyTo <= this._rowsDirtyFrom) return;
    gl.bindTexture(gl.TEXTURE_2D, this.rowTexture);
    const r0 = Math.floor(this._rowsDirtyFrom / ROW_TEX_WIDTH) | 0;
    const r1 = (Math.floor((this._rowsDirtyTo - 1) / ROW_TEX_WIDTH) + 1) | 0;
    if (r1 - r0 === 1) {
      const x0 = this._rowsDirtyFrom - r0 * ROW_TEX_WIDTH;
      const w = this._rowsDirtyTo - this._rowsDirtyFrom;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, r0, w, 1, gl.RG_INTEGER, gl.INT, this._rowData, this._rowsDirtyFrom * 2);
      this.counters[C_UPLOAD_ROWS] = this.counters[C_UPLOAD_ROWS]! + (w * 8);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r0, ROW_TEX_WIDTH, r1 - r0, gl.RG_INTEGER, gl.INT, this._rowData, r0 * ROW_TEX_WIDTH * 2);
      this.counters[C_UPLOAD_ROWS] = this.counters[C_UPLOAD_ROWS]! + ((r1 - r0) * ROW_TEX_WIDTH * 8);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    this._rowsDirtyFrom = 0x3fffffff;
    this._rowsDirtyTo = 0;
  }

  /** @hot Points the bound rect VAO at rectangle `first` (WebGL2 has no base-instance draws). */
  _pointRects(gl: WebGL2RenderingContext, first: number): void {
    const o = first * RECT_FLOATS * 4;
    gl.bindBuffer(gl.ARRAY_BUFFER, this._rectBuffer);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, RECT_FLOATS * 4, o);
    gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, RECT_FLOATS * 4, o + 16);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  /** @hot Shared 'copy' mode: copies this Surface's region of the shared canvas to its own canvas. */
  _present(source: HTMLCanvasElement | OffscreenCanvas, _y0: number): void {
    const ctx = this.ctx2d;
    if (ctx === null) return;
    ctx.drawImage(source, 0, 0, this.width, this.height, 0, 0, this.width, this.height);
  }

  /** @hot Ensures room for `n` rectangles. */
  reserveRects(n: number): void {
    if (n * RECT_FLOATS <= this.rects.length) return;
    // mem-allow: geometric growth, then reused
    const r = new Float32Array(Math.max(n, this.rects.length / RECT_FLOATS * 2) * RECT_FLOATS);
    r.set(this.rects);
    this.rects = r;
    // mem-allow: the Uint32 view of the grown buffer
    this.rectBits = new Uint32Array(r.buffer);
  }

  /** @cold */
  private _growRowData(slots: number): void {
    let n = this._rowData.length;
    while (n < slots * 2) n *= 2;
    const d = new Int32Array(n);
    d.set(this._rowData);
    d.fill(-1, this._rowData.length);
    this._rowData = d;
  }

  /** @cold */
  destroy(): void {
    const gl = this.device.gl;
    if (gl !== null && !gl.isContextLost()) {
      for (const b of this._buffers) gl.deleteBuffer(b);
      gl.deleteBuffer(this._rectBuffer);
      gl.deleteVertexArray(this.glyphVao);
      gl.deleteVertexArray(this.rectVao);
      if (this.rowTexture) gl.deleteTexture(this.rowTexture);
    }
    this.device.releaseAtlas(this.atlas);
    this.device._detach(this);
  }
}
