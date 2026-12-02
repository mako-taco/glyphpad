// Page side of the browser tests: builds editors on the benchmark bundle in lockstep mode (test
// clock, injected input, GL spy; benchmark plan §4.6) and answers the runner's queries.
import * as core from '../../packages/core/dist/index.bench.js';
import { fullscreenPass, renderPass } from '../../packages/core/dist/gpu.bench.js';
// Imports 'glyphpad' itself; the page's import map points that at the bundle above.
import * as motionBlurPlugin from '../../packages/motion-blur/dist/index.bench.js';

const { Compartment, EditorView, GpuDevice, bench, history, inputHooks, inputIntents, SelectionBuilder, codeId, keystroke } = core;
const { motionBlur } = motionBlurPlugin;
const PLUGIN_BUNDLES = ['/packages/core/dist/index.bench.js', '/packages/core/dist/gpu.bench.js', '/packages/motion-blur/dist/index.bench.js'];

const FAMILY = 'JetBrains Mono Test';
const clock = bench.useTestClock(document);
const views = [];
const effects = [];
let spies = [];
/** `ctx.restored` at every setup of the probe pass. */
const probeSetups = [];
/** A scene-stage pass that draws nothing and records its setups (context-loss test). */
const probePass = renderPass.of({
  id: 'probe',
  stage: 'scene:overlay',
  setup(ctx) {
    probeSetups.push(ctx.restored);
  },
  render() {},
});
const brokenShader = fullscreenPass({ id: 'broken', fragment: '#version 300 es\nvoid main() { nope; }' });
const throwingPass = renderPass.of({
  id: 'throws',
  stage: 'post',
  render() {
    throw new Error('render failed on purpose');
  },
});

/** Extensions for a view's effect compartment: { blur: options | true, probe, broken, throws }. */
function fx(spec) {
  if (!spec) return [];
  const out = [];
  if (spec.blur) out.push(motionBlur(spec.blur === true ? {} : spec.blur));
  if (spec.probe) out.push(probePass);
  if (spec.broken) out.push(brokenShader);
  if (spec.throws) out.push(throwingPass);
  return out;
}

async function loadFont() {
  const face = new FontFace(FAMILY, 'url(/tests/browser/fonts/JetBrainsMono-Regular.woff2)');
  await face.load();
  document.fonts.add(face);
  await document.fonts.load(`14px "${FAMILY}"`);
}
const fontReady = loadFont();

function box(width, height, left = 0, top = 0) {
  const el = document.createElement('div');
  el.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px`;
  document.body.appendChild(el);
  return el;
}

function wrap() {
  return (gl) => {
    const spy = bench.createGLSpy(gl);
    spies.push(spy);
    return spy.gl;
  };
}

/** Steps frames until none is pending, running idle work between them. */
function settle() {
  let frames = 0;
  for (let i = 0; i < 50; i++) {
    frames += clock.settle();
    clock.flushIdle();
    if (!clock.framePending) break;
  }
  return frames;
}

async function loadImage(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

function px(img) {
  const c = new OffscreenCanvas(img.width, img.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  return ctx.getImageData(0, 0, img.width, img.height).data;
}

function genLines(n, width = 60) {
  const out = [];
  const body = 'abcdefghij klmnop qrstuv wxyz ;{}()[]'.repeat(4).slice(0, width);
  for (let i = 0; i < n; i++) out.push(`${String(i).padStart(7, '0')} ${body}`);
  return out.join('\n');
}

const hookLog = [];

/** Input hooks that log every call; `consumeCode` / `consumeIntent` are reported handled. */
function loggingHooks({ consumeCode, consumeIntent }) {
  return inputHooks.of({
    keydown(e, view, info) {
      hookLog.push(['keydown', e.code, info.keystroke === keystroke(codeId(e.code), info.mods), info.composing]);
      return e.code === consumeCode;
    },
    keyup(e) {
      hookLog.push(['keyup', e.code]);
      return false;
    },
    beforeinput(e, intent) {
      hookLog.push(['beforeinput', intent]);
      return intent === consumeIntent;
    },
    composition(info) {
      hookLog.push(['composition', info.phase, info.data, info.from, info.to]);
    },
    focus() {
      hookLog.push(['focus']);
    },
    blur() {
      hookLog.push(['blur']);
    },
  });
}

const isNative = (f) => Function.prototype.toString.call(f).includes('[native code]');

const api = {
  bench: bench !== null,
  async create({ doc, gen, width = 480, height = 240, left = 0, top = 0, shared = false, smooth = false, theme, size = 14, spy = true, hooks, intents, effects: fxSpec = null, mouse }) {
    await fontReady;
    if (gen) doc = gen.lines !== undefined ? genLines(gen.lines) : gen.repeat.repeat(gen.count);
    const parent = box(width, height, left, top);
    const gpuOptions = spy ? { wrapContext: wrap() } : {};
    if (!spy) spies.push(null);
    let gpu;
    if (shared === true) {
      api.sharedDevice ??= GpuDevice.create({ shared: true, wrapContext: wrap() });
      gpu = api.sharedDevice;
    }
    const compartment = new Compartment();
    effects.push(compartment);
    const extensions = [history(), compartment.of(fx(fxSpec))];
    if (hooks) extensions.push(loggingHooks(hooks));
    if (intents !== undefined) extensions.push(inputIntents.of(intents));
    const view = new EditorView({
      parent,
      doc,
      extensions,
      gpu,
      gpuOptions,
      font: { family: `"${FAMILY}"`, size },
      wheel: { smooth },
      theme,
      mouse,
    });
    view.on('contextmenu', (_v, info) => {
      api.menus.push({ pos: info.pos, inSelection: info.inSelection });
      info.event.preventDefault();
    });
    parent.id = `v${views.length}`;
    views.push(view);
    settle();
    return views.length - 1;
  },
  settle,
  /** Reconfigures view `i`'s effect compartment (see `fx`). */
  setEffects(i, spec) {
    views[i].dispatch({ effects: effects[i].reconfigure(fx(spec)) });
  },
  /** Pins FrameInfo.scrollVelocity.y (CSS px/s), or unpins it with null. */
  pinVelocity(i, vy) {
    bench.pinScrollVelocity(views[i], vy === null ? null : { x: 0, y: vy });
  },
  passInfo(i) {
    const v = views[i];
    const c = v.stats.counters;
    return {
      velocity: Array.from(v.frameInfo.scrollVelocity),
      cursor: Array.from(v.frameInfo.mainCursor),
      cursorCoords: v.coordsAtPos(v.state.selection.head(v.state.selection.main)),
      dpr: v.metrics.dpr,
      passesRun: c[17],
      activeHolds: c[18],
      targetsAlive: c[9],
      holds: v.stats.activeHolds,
      passes: v.stats.passes,
      gpuMemory: v.stats.gpuMemory,
      errors: Object.fromEntries(v.passErrors),
      probeSetups: probeSetups.slice(),
      framePending: clock.framePending,
    };
  },
  onPassError(i) {
    api.passErrorEvents = 0;
    views[i].on('passerror', () => api.passErrorEvents++);
  },
  step(n = 1, ms = 1000 / 60) {
    for (let i = 0; i < n; i++) clock.step(ms);
  },
  wheel(i, dx, dy, mode = 0, frames = 1) {
    const handled = bench.injectWheel(views[i], dx, dy, mode, false, clock.time);
    for (let f = 0; f < frames; f++) clock.step();
    return handled;
  },
  scrollTo(i, top, left) {
    views[i].scrollTo({ top, left });
    return settle();
  },
  info(i) {
    const v = views[i];
    return {
      scrollTop: v.scrollTop,
      scrollLeft: v.scrollLeft,
      maxScrollTop: v.maxScrollTop,
      contentColumns: v.contentColumns,
      cellW: v.metrics.cellW,
      lineH: v.metrics.lineH,
      dpr: v.metrics.dpr,
      monospace: v.metrics.monospace,
      frames: v.stats.frames,
    };
  },
  /** GL spy of view `i`'s device (private devices; the shared device is the last spy created). */
  spy(i) {
    const spy = views[i].device === api.sharedDevice ? spies[spies.length - 1] : spies[i];
    return { calls: { ...spy.calls }, uploadBytes: spy.uploadBytes, live: { ...spy.live } };
  },
  resetSpies() {
    for (const s of spies) s.reset();
  },
  counters(i) {
    return Array.from(views[i].stats.counters);
  },
  /** 600 frames of scrolling, for the allocation test: down `lines` lines and back, repeatedly. */
  scrollLoop(i, frames, pxPerFrame) {
    const v = views[i];
    let dir = 1;
    for (let f = 0; f < frames; f++) {
      if (v.scrollTop + pxPerFrame > v.maxScrollTop || (dir < 0 && v.scrollTop - pxPerFrame < 0)) dir = -dir;
      bench.injectWheel(v, 0, dir * pxPerFrame, 0, false, clock.time);
      clock.step();
    }
    return v.scrollTop;
  },
  /**
   * Compiles every library function reachable from view `i` (and the bundle's exports) with
   * TurboFan on its next call, so allocation tests measure one tier instead of whichever tiers V8
   * reached by then. Needs --js-flags=--allow-natives-syntax.
   */
  optimizeAll(i) {
    const opt = new Function('f', '%PrepareFunctionForOptimization(f); %OptimizeFunctionOnNextCall(f);');
    const protos = new Set();
    const fns = new Set();
    const seen = new Set();
    const visit = (o, depth) => {
      if (o === null || typeof o !== 'object' || seen.has(o) || depth > 4 || ArrayBuffer.isView(o)) return;
      seen.add(o);
      if (typeof o.constructor === 'function' && isNative(o.constructor)) return;
      protos.add(Object.getPrototypeOf(o));
      for (const k of Object.keys(o)) {
        // Closures held by reachable objects: render pass specs and their plugin callbacks.
        if (typeof o[k] === 'function') fns.add(o[k]);
        else visit(o[k], depth + 1);
      }
    };
    visit(views[i], 0);
    for (const v of Object.values(core)) {
      if (typeof v !== 'function') continue;
      fns.add(v);
      if (v.prototype) protos.add(v.prototype);
    }
    for (const p of protos) {
      for (const k of Object.getOwnPropertyNames(p)) {
        if (k === 'constructor') continue;
        const d = Object.getOwnPropertyDescriptor(p, k);
        for (const f of [d.value, d.get, d.set]) if (typeof f === 'function') fns.add(f);
      }
    }
    let n = 0;
    for (const f of fns) {
      if (isNative(f) || f.prototype !== undefined) continue;
      opt(f);
      n++;
    }
    return n;
  },
  /**
   * Replays a wheel stream `events` ([t ms, deltaX, deltaY] in CSS px, deltaMode `mode`) at
   * `frameMs` frames. `coalesce` sums the events of each frame into one, delivered just before the
   * frame (Chrome's rAF-aligned input); otherwise each event is delivered at its own time (Safari).
   * Returns per frame: [events, scrollTop moved (CSS px), input not yet applied (CSS px), upload B, rows laid out].
   */
  wheelStream(i, events, { frameMs = 1000 / 60, coalesce = true, mode = 0, tailMs = 400 } = {}) {
    const v = views[i];
    const out = [];
    const t0 = clock.time;
    const end = (events.length ? events[events.length - 1][0] : 0) + tailMs;
    let e = 0;
    let sent = v.scrollTop;
    const clamp = (y) => Math.max(0, Math.min(v.maxScrollTop, y));
    for (let ft = frameMs; ft <= end + frameMs; ft += frameMs) {
      let n = 0;
      let sx = 0;
      let sy = 0;
      while (e < events.length && events[e][0] < ft) {
        const [t, dx, dy] = events[e++];
        n++;
        if (coalesce) {
          sx += dx;
          sy += dy;
        } else if (bench.injectWheel(v, dx, dy, mode, false, t0 + t)) sent = clamp(sent + (mode === 1 ? dy * (v.metrics.lineH / v.metrics.dpr) : dy));
      }
      if (coalesce && n > 0 && bench.injectWheel(v, sx, sy, mode, false, t0 + ft - 0.5)) sent = clamp(sent + (mode === 1 ? sy * (v.metrics.lineH / v.metrics.dpr) : sy));
      const before = v.scrollTop;
      const framesBefore = v.stats.frames;
      clock.step(ft - (clock.time - t0));
      // Counters keep the last frame's values when no frame ran.
      const ran = v.stats.frames !== framesBefore;
      const c = v.stats.counters;
      let up = 0;
      if (ran) for (let k = 0; k < 7; k++) up += c[k];
      out.push([n, v.scrollTop - before, sent - v.scrollTop, up, ran ? c[11] : 0]);
    }
    return out;
  },
  setClock(on) {
    bench.setClock(on);
  },
  stats(i) {
    return views[i].stats.summary();
  },
  loseContext(i) {
    api.loseExt = views[i].device.gl.getExtension('WEBGL_lose_context');
    api.loseExt.loseContext();
  },
  restoreContext() {
    api.loseExt.restoreContext();
  },
  contextLost(i) {
    return views[i].device.gl.isContextLost();
  },
  edit(i, from, to, insert) {
    views[i].dispatch({ changes: { from, to, insert } });
    return settle();
  },
  focus(i) {
    views[i].focus();
    return views[i].hasFocus;
  },
  blur(i) {
    views[i].blur();
  },
  text(i) {
    return views[i].state.sliceDoc();
  },
  /** Selection as [[anchor, head], …] and the main index. */
  sel(i) {
    // Pointer drags are sampled per frame; selectionchange is async: read what the next event would see.
    settle();
    views[i]._input._catchUp();
    const s = views[i].state.selection;
    const ranges = [];
    for (let k = 0; k < s.count; k++) ranges.push([s.anchor(k), s.head(k)]);
    return { ranges, main: s.main };
  },
  setSel(i, ranges, main) {
    const b = new SelectionBuilder();
    for (const [a, h] of ranges) b.add(a, h ?? a);
    views[i].dispatch({ selection: b.finish(main ?? ranges.length - 1) });
    return settle();
  },
  exec(i, id, args) {
    const r = views[i].exec(id, args);
    settle();
    return r;
  },
  context(i, name) {
    return views[i].context.get(name);
  },
  composing(i) {
    return views[i].isComposing;
  },
  hookLog() {
    return hookLog.splice(0);
  },
  input(i) {
    const ta = views[i].inputTarget;
    return { value: ta.value, start: ta.selectionStart, end: ta.selectionEnd, focused: document.activeElement === ta };
  },
  /** Page coordinates a quarter into the cell at `pos` (nearer its left edge). */
  pagePos(i, pos) {
    const v = views[i];
    const c = v.coordsAtPos(pos);
    const r = v.dom.getBoundingClientRect();
    return { x: r.left + c.left + v.metrics.cellW / v.metrics.dpr / 4, y: r.top + (c.top + c.bottom) / 2 };
  },
  /** Fires a copy or cut event on the input element; returns the clipboard data written. */
  copy(i, cut = false) {
    const dt = new DataTransfer();
    const e = new ClipboardEvent(cut ? 'cut' : 'copy', { clipboardData: dt, bubbles: true, cancelable: true });
    views[i].inputTarget.dispatchEvent(e);
    settle();
    return { plain: dt.getData('text/plain'), payload: dt.getData('application/x-glyphpad'), prevented: e.defaultPrevented };
  },
  paste(i, text, payload = '') {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    if (payload) dt.setData('application/x-glyphpad', payload);
    views[i].inputTarget.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return settle();
  },
  menus: [],
  menusReset() {
    return api.menus.splice(0);
  },
  /** Gesture state: touch handles shown, drop caret position. */
  mouse(i) {
    const m = views[i]._mouse;
    return { handles: m.handlesFor !== null && m.handlesFor === views[i].state.selection, dropPos: m.dropPos, active: m.active };
  },
  /** Page coordinates of a touch handle knob (0 start, 1 end). */
  handlePos(i, end) {
    const v = views[i];
    const c = v._mouse.handleGeometry(v.state.selection, end);
    const r = v.dom.getBoundingClientRect();
    return { x: r.left + c.x, y: r.top + c.y };
  },
  destroy(i) {
    views[i].destroy();
    views[i].dom.parentElement?.remove();
  },
  /** Mean absolute difference and share of pixels differing by more than 32 between two PNGs. */
  async diff(a, b) {
    const [ia, ib] = await Promise.all([loadImage(a), loadImage(b)]);
    if (ia.width !== ib.width || ia.height !== ib.height) return { sizeMismatch: true, meanAbs: 255, pctOver32: 100 };
    const da = px(ia);
    const db = px(ib);
    let sum = 0;
    let over = 0;
    const n = da.length / 4;
    for (let p = 0; p < da.length; p += 4) {
      const d = Math.max(Math.abs(da[p] - db[p]), Math.abs(da[p + 1] - db[p + 1]), Math.abs(da[p + 2] - db[p + 2]));
      sum += d;
      if (d > 32) over++;
    }
    return { meanAbs: sum / n, pctOver32: (100 * over) / n };
  },
  /** Fraction of pixels that differ from the background (ink coverage) in a PNG. */
  async ink(src, bg = [255, 255, 255]) {
    const d = px(await loadImage(src));
    let ink = 0;
    for (let p = 0; p < d.length; p += 4) {
      if (Math.abs(d[p] - bg[0]) + Math.abs(d[p + 1] - bg[1]) + Math.abs(d[p + 2] - bg[2]) > 48) ink++;
    }
    return ink / (d.length / 4);
  },
};

api.PLUGIN_BUNDLES = PLUGIN_BUNDLES;
window.t = api;
window.tReady = fontReady.then(() => true);
