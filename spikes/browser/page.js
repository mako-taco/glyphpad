// In-page code for the M0 browser spikes (loaded by run.ts with page.addScriptTag).
// Exposes window.spike = { smoke, d2Render, analyze, compose, d10, imeSetup, imeLog }.

const FAMILY = '"JetBrains Mono", "DejaVu Sans Mono", monospace';
const SAMPLE = [
  'function layout(rows, cols) { // {}[]()<>=!&|',
  '  const cell = Math.round(advance * dpr); 0O1lIi',
  "  if (x !== y && z >= 42) return `${a}:${b}`;",
  '  for (let i = 0; i < n; i++) sum += a[i] * 0.5;',
  "  print('%s=%d', key, value); # $@^~?;,.:\"'",
  '}',
];

function smoke() {
  const c = document.createElement('canvas');
  c.width = c.height = 4;
  const gl = c.getContext('webgl2');
  if (!gl) return { webgl2: false };
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  gl.clearColor(1, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const px = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return {
    webgl2: true,
    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
    maxArrayTextureLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS),
    timerQuery: !!gl.getExtension('EXT_disjoint_timer_query_webgl2'),
    clearReadback: Array.from(px),
  };
}

/** Font metrics snapped to device pixels (plan §5.1). */
function metrics(size, dpr) {
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = `${size}px ${FAMILY}`;
  const m = ctx.measureText('M');
  const advance = m.width; // CSS px
  const probe = ['i', 'M', '0', '_', 'W'].map((ch) => ctx.measureText(ch).width);
  const lineHeightCss = Math.round(size * 1.4);
  return {
    advance,
    monospace: probe.every((w) => w === advance),
    cellW: Math.round(advance * dpr), // device px
    lineH: Math.round(lineHeightCss * dpr),
    lineHeightCss,
    ascent: m.fontBoundingBoxAscent * dpr,
    descent: m.fontBoundingBoxDescent * dpr,
  };
}

/**
 * Renders SAMPLE three ways at one size: DOM <pre>, WebGL2 bitmap atlas on the snapped grid, and
 * Canvas2D fillText (whole lines, natural advance). Also a Canvas2D per-cell grid render, which the
 * atlas should reproduce exactly. Returns geometry and timings.
 */
async function d2Render(size) {
  await document.fonts.load(`${size}px "JetBrains Mono"`);
  const dpr = window.devicePixelRatio;
  const M = metrics(size, dpr);
  const cols = Math.max(...SAMPLE.map((l) => l.length));
  const wDev = cols * M.cellW + 8;
  const hDev = SAMPLE.length * M.lineH;
  const wCss = Math.ceil(wDev / dpr);
  const hCss = Math.ceil(hDev / dpr);
  const backW = Math.round(wCss * dpr);
  const backH = Math.round(hCss * dpr);
  const formulaBaseline = Math.round((M.lineH - (M.ascent + M.descent)) / 2 + M.ascent);

  document.body.innerHTML = '';
  document.body.style.cssText = 'margin:0;background:#fff';
  const mk = (tag, id) => {
    const el = document.createElement(tag);
    el.id = id;
    el.style.cssText = `display:block;width:${wCss}px;height:${hCss}px;margin:0 0 8px 0;background:#fff`;
    document.body.appendChild(el);
    return el;
  };
  const pre = mk('pre', 'dom');
  pre.style.font = `${size}px/${M.lineHeightCss}px ${FAMILY}`;
  pre.style.color = '#000';
  pre.style.overflow = 'hidden';
  // The grid has no ligatures (plan D3); JetBrains Mono enables them by default.
  pre.style.fontVariantLigatures = 'none';
  pre.style.fontFeatureSettings = '"calt" 0, "liga" 0';
  pre.textContent = SAMPLE.join('\n');
  // DOM baseline of the first line, measured with a zero-height inline-block probe.
  const probe = document.createElement('span');
  probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
  pre.insertBefore(probe, pre.firstChild);
  const domBaselineCss = probe.getBoundingClientRect().top - pre.getBoundingClientRect().top;
  const baseline = Math.round(domBaselineCss * dpr);

  // --- atlas: one slot per glyph, padded for overhang, rasterized at exact device size ---
  const pad = Math.ceil(M.cellW / 2);
  const slotW = M.cellW + 2 * pad;
  const glyphs = [];
  for (let c = 32; c < 127; c++) glyphs.push(String.fromCharCode(c));
  const t0 = performance.now();
  const styles = ['', 'bold ', 'italic ', 'italic bold '];
  const perRow = Math.floor(2048 / slotW);
  const atlas = new OffscreenCanvas(2048, Math.ceil((glyphs.length * styles.length) / perRow) * M.lineH);
  const actx = atlas.getContext('2d');
  actx.textBaseline = 'alphabetic';
  actx.fillStyle = '#000';
  const slotOf = new Map();
  let slot = 0;
  for (const st of styles) {
    actx.font = `${st}${size * dpr}px ${FAMILY}`;
    for (const g of glyphs) {
      const sx = (slot % perRow) * slotW;
      const sy = Math.floor(slot / perRow) * M.lineH;
      actx.fillText(g, sx + pad, sy + baseline);
      if (st === '') slotOf.set(g, slot);
      slot++;
    }
  }
  const rasterMs = performance.now() - t0;
  const t1 = performance.now();
  const atlasData = actx.getImageData(0, 0, atlas.width, atlas.height);
  const readbackMs = performance.now() - t1;

  const glCanvas = mk('canvas', 'atlas');
  glCanvas.width = backW;
  glCanvas.height = backH;
  const gl = glCanvas.getContext('webgl2', { antialias: false, premultipliedAlpha: true, alpha: false });
  const vs = `#version 300 es
    in vec3 inst; // x, y (device px), slot
    uniform vec2 view; uniform float slotW; uniform float lineH; uniform float perRow;
    out vec2 uv;
    void main() {
      vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
      vec2 p = inst.xy + corner * vec2(slotW, lineH);
      float s = inst.z;
      uv = vec2(mod(s, perRow) * slotW, floor(s / perRow) * lineH) + corner * vec2(slotW, lineH);
      gl_Position = vec4(p / view * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
    }`;
  const fs = `#version 300 es
    precision highp float;
    uniform sampler2D tex;
    in vec2 uv; out vec4 color;
    void main() {
      float a = texelFetch(tex, ivec2(uv), 0).a;
      color = vec4(0.0, 0.0, 0.0, a); // black text, premultiplied
    }`;
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(prog);
  gl.useProgram(prog);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, atlas.width, atlas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, atlasData.data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const inst = [];
  SAMPLE.forEach((line, row) => {
    for (let col = 0; col < line.length; col++) {
      if (line[col] === ' ') continue;
      inst.push(col * M.cellW - pad, row * M.lineH, slotOf.get(line[col]));
    }
  });
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(inst), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'inst');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(loc, 1);
  gl.uniform2f(gl.getUniformLocation(prog, 'view'), backW, backH);
  gl.uniform1f(gl.getUniformLocation(prog, 'slotW'), slotW);
  gl.uniform1f(gl.getUniformLocation(prog, 'lineH'), M.lineH);
  gl.uniform1f(gl.getUniformLocation(prog, 'perRow'), perRow);
  gl.viewport(0, 0, backW, backH);
  gl.clearColor(1, 1, 1, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, inst.length / 3);
  gl.finish();

  const c2d = (id, perCell) => {
    const cv = mk('canvas', id);
    cv.width = backW;
    cv.height = backH;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, backW, backH);
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'alphabetic';
    ctx.font = `${size * dpr}px ${FAMILY}`;
    ctx.textRendering = 'optimizeSpeed'; // no ligatures, like the DOM reference
    SAMPLE.forEach((line, row) => {
      if (perCell) for (let col = 0; col < line.length; col++) ctx.fillText(line[col], col * M.cellW, row * M.lineH + baseline);
      else ctx.fillText(line, 0, row * M.lineH + baseline);
    });
  };
  c2d('canvasLine', false);
  c2d('canvasGrid', true);

  // Columns until the snapped grid drifts a full device pixel from the natural advance.
  const drift = Math.abs(M.cellW - M.advance * dpr);
  return {
    size,
    dpr,
    advanceCss: M.advance,
    cellW: M.cellW,
    lineH: M.lineH,
    monospace: M.monospace,
    snapDriftPerColPx: drift,
    colsUntil1pxDrift: drift === 0 ? null : Math.ceil(1 / drift),
    driftAt80ColsPx: drift * 80,
    domBaselineCss,
    baselineDev: baseline,
    formulaBaselineDev: formulaBaseline,
    warmupGlyphs: glyphs.length * styles.length,
    warmupRasterMs: rasterMs,
    atlasReadbackMs: readbackMs,
    backW,
    backH,
  };
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.addEventListener('load', () => resolve(img));
    img.addEventListener('error', reject);
    img.src = url;
  });
}

async function grayOf(url, w, h) {
  const img = await loadImage(url);
  const cv = new OffscreenCanvas(w, h);
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
  return g;
}

function diffGray(a, b) {
  let sum = 0;
  let big = 0;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    sum += d;
    if (d > 32) big++;
    if (d > max) max = d;
  }
  return { meanAbs: sum / a.length, pctOver32: (100 * big) / a.length, max };
}

/** Ink (sum of darkness), sharpness (mean gradient on inked pixels) and diffs between screenshots. */
async function analyze(shots, w, h) {
  const g = {};
  for (const [k, url] of Object.entries(shots)) g[k] = await grayOf(url, w, h);
  const stats = (a) => {
    let ink = 0;
    let grad = 0;
    let n = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        ink += 255 - a[i];
        const gx = a[i + 1] - a[i - 1];
        const gy = a[i + w] - a[i - w];
        const m = Math.hypot(gx, gy);
        if (m > 8) {
          grad += m;
          n++;
        }
      }
    }
    return { ink: Math.round(ink), sharpness: n ? grad / n : 0, edgePixels: n };
  };
  const out = { stats: {}, diffs: {} };
  for (const k of Object.keys(g)) out.stats[k] = stats(g[k]);
  out.diffs.atlasVsCanvasGrid = diffGray(g.atlas, g.canvasGrid);
  out.diffs.atlasVsDom = diffGray(g.atlas, g.dom);
  out.diffs.canvasLineVsDom = diffGray(g.canvasLine, g.dom);
  out.diffs.canvasGridVsCanvasLine = diffGray(g.canvasGrid, g.canvasLine);
  return out;
}

/** Stacks the screenshots with labels plus an amplified atlas-vs-DOM diff; returns a PNG data URL. */
async function compose(shots, w, h, title) {
  const order = ['dom', 'atlas', 'canvasLine', 'canvasGrid'];
  const labelH = 18;
  const cv = new OffscreenCanvas(w, (h + labelH) * (order.length + 1) + labelH);
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.fillStyle = '#c00';
  ctx.font = '12px sans-serif';
  ctx.fillText(title, 4, 13);
  const names = { dom: 'DOM <pre>', atlas: 'WebGL2 bitmap atlas (snapped grid)', canvasLine: 'Canvas2D fillText, whole lines', canvasGrid: 'Canvas2D fillText per cell (snapped grid)' };
  let y = labelH;
  for (const k of order) {
    ctx.fillStyle = '#06c';
    ctx.fillText(names[k], 4, y + 13);
    ctx.drawImage(await loadImage(shots[k]), 0, y + labelH);
    y += h + labelH;
  }
  ctx.fillStyle = '#06c';
  ctx.fillText('|atlas - DOM| x4 (dark = different)', 4, y + 13);
  const a = await grayOf(shots.atlas, w, h);
  const b = await grayOf(shots.dom, w, h);
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const v = 255 - Math.min(255, Math.abs(a[i] - b[i]) * 4);
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, y + labelH);
  const blob = await cv.convertToBlob({ type: 'image/png' });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Native scroll container limits and the precision of custom scroll math (D10). */
function d10() {
  const lineH = 20;
  const results = [];
  for (const lines of [100_000, 1_000_000, 1_670_000, 2_000_000, 10_000_000]) {
    document.body.innerHTML = '';
    const sc = document.createElement('div');
    sc.style.cssText = 'width:800px;height:600px;overflow:auto';
    const inner = document.createElement('div');
    inner.style.cssText = `height:${lines * lineH}px;width:1px`;
    sc.appendChild(inner);
    document.body.appendChild(sc);
    sc.scrollTop = 1e12;
    const maxTop = sc.scrollTop;
    const reachableLines = Math.floor((maxTop + sc.clientHeight) / lineH);
    results.push({
      lines,
      requestedPx: lines * lineH,
      scrollHeight: sc.scrollHeight,
      maxScrollTop: maxTop,
      reachableLines,
      allLinesReachable: reachableLines >= lines,
    });
  }
  // Custom scrolling keeps scrollTop as a float64 in document px and renders rows relative to the
  // first visible line, so precision is exact; a float32 absolute y (e.g. in a vertex shader) is not.
  const lines = 10_000_000;
  const docPx = lines * lineH;
  const f32 = new Float32Array(1);
  const ulp32 = (x) => {
    f32[0] = x;
    const a = f32[0];
    const u = new Uint32Array(f32.buffer);
    u[0] += 1;
    return f32[0] - a;
  };
  const track = 600;
  const thumb = Math.max(24, (track * 600) / docPx);
  return {
    native: results,
    custom: {
      lines,
      docPx,
      float64ExactUpToPx: 2 ** 53,
      float32UlpAtDocEndPx: ulp32(docPx),
      float32UlpAt1MLinesPx: ulp32(1_000_000 * lineH),
      thumbPx: thumb,
      linesPerThumbPx: (lines - 30) / (track - thumb),
    },
  };
}

const imeEvents = [];
function imeSetup() {
  document.body.innerHTML = '<textarea id="ta" style="width:400px;height:100px"></textarea>';
  const ta = document.getElementById('ta');
  for (const type of ['keydown', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input']) {
    ta.addEventListener(type, (e) =>
      imeEvents.push({
        type,
        data: e.data ?? null,
        inputType: e.inputType ?? null,
        isComposing: e.isComposing ?? null,
        key: e.key ?? null,
        keyCode: e.keyCode ?? null,
        value: ta.value,
        selStart: ta.selectionStart,
        selEnd: ta.selectionEnd,
      }),
    );
  }
  ta.focus();
}
function imeLog() {
  return imeEvents;
}

window.spike = { smoke, d2Render, analyze, compose, d10, imeSetup, imeLog };
