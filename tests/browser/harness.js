// Page side of the browser tests: builds editors on the benchmark bundle in lockstep mode (test
// clock, injected input, GL spy; benchmark plan §4.6) and answers the runner's queries.
import * as core from '../../packages/core/dist/index.bench.js';
import { fullscreenPass, passBudget, renderPass } from '../../packages/core/dist/gpu.bench.js';
import { lineNumbers } from '../../packages/core/dist/gutter.bench.js';
import { highlightActiveLine } from '../../packages/core/dist/active-line.bench.js';
import { bracketMatching, closeBrackets } from '../../packages/core/dist/brackets.bench.js';
import { indentGuides } from '../../packages/core/dist/indent-guides.bench.js';
import { highlightOccurrences } from '../../packages/core/dist/occurrences.bench.js';
import { highlightWhitespace } from '../../packages/core/dist/whitespace.bench.js';
import { search, SearchQuery, setSearchQuery } from '../../packages/core/dist/search.bench.js';
import { announcements } from '../../packages/core/dist/announce.bench.js';
import { foldGutter, folding } from '../../packages/core/dist/fold.bench.js';
import { hoverTooltip, tooltipBox } from '../../packages/core/dist/tooltip.bench.js';
// Imports 'glyphpad' itself; the page's import map points that at the bundle above.
import * as motionBlurPlugin from '../../packages/motion-blur/dist/index.bench.js';
// Syntax highlighting (M7): subpath bundles and Lezer through the page's import map.
import { language, lezer, lezerBracketMatch, syntaxTree } from 'glyphpad/lang-lezer';
import { textmate, textmatePlugin } from 'glyphpad/lang-textmate';
import { canvas2d } from 'glyphpad/canvas2d';
import { OverlayDevice } from 'glyphpad/overlay';
import { dark as darkSyntax } from 'glyphpad/themes/dark';
import { light as lightSyntax } from 'glyphpad/themes/light';
import { parser as jsParser } from '@lezer/javascript';

const { Compartment, EditorView, GpuDevice, bench, history, inputHooks, inputIntents, SelectionBuilder, codeId, keystroke } = core;
const { motionBlur } = motionBlurPlugin;
const BUILTIN_BUNDLES = ['active-line', 'brackets', 'indent-guides', 'occurrences', 'whitespace', 'panel', 'search', 'tooltip', 'announce', 'fold'].map((n) => `/packages/core/dist/${n}.bench.js`);
const PLUGIN_BUNDLES = ['/packages/core/dist/index.bench.js', '/packages/core/dist/gpu.bench.js', '/packages/core/dist/gutter.bench.js', ...BUILTIN_BUNDLES, '/packages/motion-blur/dist/index.bench.js'];
const { Decoration, decorations, domEventHandlers, exceptionSink, gutter, inputHandler, mouseSelectionStyle, renderLayer, SelectionSet, StateField, updateListener, ViewPlugin } = core;

const FAMILY = 'JetBrains Mono Test';
const clock = bench.useTestClock(document);
const views = [];
const effects = [];
const extCompartments = [];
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

/** What the extension-API test extensions saw (see `ext`). */
const extLog = { errors: [], plugin: [], listener: [], dom: [], gutter: [], deviceSetups: 0, deviceDisposes: 0, fallback: 0, updates: 0, unsupported: [], budget: [] };

const toggleBreakpoint = core.StateEffectType.define();
const breakpoints = StateField.define({
  create: () => new Set(),
  update(set, tr) {
    for (const e of tr.effects) {
      if (!e.is(toggleBreakpoint)) continue;
      set = new Set(set);
      if (set.has(e.value)) set.delete(e.value);
      else set.add(e.value);
    }
    return set;
  },
});

/** Mark styles and the ranges they cover in the `decos` sample: [style spec, from, to]. */
const DECOS = [
  [{ background: '#ffe08a' }, 0, 8],
  [{ color: '#c00000' }, 9, 12],
  [{ underline: 'squiggle', color: '#e01010' }, 30, 36],
  [{ underline: 'solid', color: '#1060e0' }, 40, 46],
  [{ strikethrough: true, color: '#606060' }, 50, 55],
];

/** A view plugin that records its lifecycle; with `dispatchOnEdit` it dispatches from `update`. */
function probePlugin(opts = {}) {
  return ViewPlugin.define((view) => {
    extLog.plugin.push(['create', view.state.doc.length]);
    return {
      update(u) {
        extLog.plugin.push(['update', u.transactions.length, u.docChanged, u.selectionSet, u.viewportChanged, u.focusChanged, u.configChanged]);
        if (opts.dispatchOnEdit && u.docChanged) u.view.dispatch({ selection: { anchor: 0 } });
        if (opts.throwAfter !== undefined && extLog.plugin.filter((e) => e[0] === 'update').length > opts.throwAfter) throw new Error('plugin update failed on purpose');
      },
      destroy() {
        extLog.plugin.push(['destroy']);
      },
    };
  });
}

const javascript = lezer({ parser: jsParser, name: 'javascript', lineComment: '//' });
const javascriptWorker = lezer({
  parser: jsParser,
  name: 'javascript',
  lineComment: '//',
  worker: () => new Worker('/tests/browser/out/lezer.worker.js', { type: 'module' }),
});

/** Extension-API extensions by name, for `create({ ext })`. */
const python = textmate({
  scopeName: 'source.python',
  grammar: () => fetch('/packages/core/node_modules/tm-grammars/grammars/python.json').then((r) => r.json()),
  workerUrl: '/packages/core/dist/lang-textmate.worker.js',
  wasmUrl: '/packages/core/dist/onig.wasm',
});

const EXT = {
  js: () => javascript,
  jsWorker: () => javascriptWorker,
  python: () => python,
  /** One line per style, then styles mixed inside a line (§6.1). */
  fontStyles: () =>
    decorations.of(
      Decoration.set([
        { from: 0, to: 24, value: Decoration.mark({ fontWeight: 'bold' }) },
        { from: 25, to: 49, value: Decoration.mark({ fontStyle: 'italic' }) },
        { from: 50, to: 74, value: Decoration.mark({ fontWeight: 'bold', fontStyle: 'italic', color: '#b3261e' }) },
        { from: 80, to: 85, value: Decoration.mark({ fontWeight: 'bold' }) },
        { from: 82, to: 90, value: Decoration.mark({ fontStyle: 'italic' }) },
      ]),
    ),
  lightSyntax: () => lightSyntax,
  darkSyntax: () => darkSyntax,
  sink: () => exceptionSink.of((e, where) => extLog.errors.push([where, String(e?.message ?? e)])),
  lines: () => lineNumbers(),
  decos: () =>
    decorations.of(
      Decoration.set([
        ...DECOS.map(([spec, from, to]) => ({ from, to, value: Decoration.mark(spec) })),
        { from: 64, to: 64, value: Decoration.line({ background: '#e8f2ff' }) },
      ]),
    ),
  layer: () =>
    renderLayer.of({
      under: true,
      build(view, sink, first, last) {
        for (let l = first; l <= last; l++) sink.cells(l, 4, 5, 0xd0d0d0ff, 2);
      },
    }),
  /** The M6b built-ins that draw (plan §8.9). */
  builtins: () => [highlightActiveLine(), bracketMatching(), indentGuides(), highlightOccurrences(), highlightWhitespace()],
  closeBrackets: () => closeBrackets(),
  search: () => search(),
  announce: () => announcements,
  fold: () => [folding(), foldGutter()],
  /** A hover tooltip naming the word under the pointer. */
  hover: () =>
    hoverTooltip(
      (view, pos) => {
        const doc = view.state.doc;
        let a = pos;
        let b = pos;
        while (a > 0 && /\w/.test(doc.sliceString(a - 1, a))) a--;
        while (b < doc.length && /\w/.test(doc.sliceString(b, b + 1))) b++;
        return a === b ? null : { pos: a, create: () => ({ dom: tooltipBox(`word: ${doc.sliceString(a, b)}`) }) };
      },
      { delay: 30 },
    ),
  probe: () => probePlugin(),
  /** A plugin that only counts its updates (allocation tests: allocations inlined into the core would count). */
  counter: () =>
    ViewPlugin.define(() => ({
      update() {
        extLog.updates++;
      },
    })),
  probeDispatch: () => probePlugin({ dispatchOnEdit: true }),
  probeThrows: () => probePlugin({ throwAfter: 1 }),
  listener: () => updateListener.of((u) => extLog.listener.push([u.transactions.length, u.docChanged, u.selectionSet])),
  dom: () =>
    domEventHandlers.of({
      pointerdown(e) {
        extLog.dom.push(e.type);
        return api.domConsume === true;
      },
    }),
  autoClose: () =>
    inputHandler.of((view, from, to, text) => {
      if (text !== '(') return false;
      view.dispatch({ changes: { from, to, insert: '()' }, selection: { anchor: from + 1 } });
      return true;
    }),
  selectAll: () =>
    mouseSelectionStyle.of((view, e) => (e.ctrlKey && e.altKey ? { get: () => SelectionSet.range(0, view.state.doc.length) } : null)),
  breakpoints: () => [
    breakpoints,
    gutter({
      id: 'breakpoints',
      width: 1,
      lineDependent: false,
      color: '#d01010',
      lineText(view, line, out) {
        if (!view.state.field(breakpoints).has(line)) return 0;
        out[0] = 0x25cf;
        return 1;
      },
      changed: (state, prev) => state.field(breakpoints) !== prev.field(breakpoints),
      pointerdown(view, line) {
        extLog.gutter.push(line);
        view.dispatch({ effects: toggleBreakpoint.of(line) });
        return true;
      },
    }),
  ],
  devicePass: () =>
    renderPass.of({
      id: 'device-scoped',
      stage: 'scene:overlay',
      setupDevice(dctx) {
        extLog.deviceSetups++;
        dctx.texture({ width: 4, height: 4 });
      },
      disposeDevice() {
        extLog.deviceDisposes++;
      },
      setup(ctx) {
        if (!ctx.device) throw new Error('no device context');
      },
      render() {},
      fallback2d(ctx2d) {
        extLog.fallback++;
        ctx2d.fillStyle = 'rgba(255,0,0,0.25)';
        ctx2d.fillRect(0, 0, 40, 40);
      },
    }),
  slowPass: () => [
    passBudget.of({ cpuMs: 0.01, autoDisable: true }),
    renderPass.of({
      id: 'slow',
      stage: 'scene:overlay',
      render() {
        const end = performance.now() + 0.2;
        while (performance.now() < end);
      },
    }),
  ],
};

/** Extensions for a view's effect compartment: { blur: options | true, probe, broken, throws }. */
function fx(spec) {
  if (!spec) return [];
  const out = [];
  if (spec.blur) out.push(motionBlur(spec.blur === true ? {} : spec.blur));
  if (spec.budget) out.push(passBudget.of(spec.budget));
  if (spec.probe) out.push(probePass);
  if (spec.broken) out.push(brokenShader);
  if (spec.throws) out.push(throwingPass);
  return out;
}

/** The four faces of §6.1, so bold and italic tokens use real faces rather than synthetic ones. */
const FACES = [
  ['Regular', 'normal', 'normal'],
  ['Bold', 'bold', 'normal'],
  ['Italic', 'normal', 'italic'],
  ['BoldItalic', 'bold', 'italic'],
];

async function loadFont() {
  for (const [file, weight, style] of FACES) {
    const face = new FontFace(FAMILY, `url(/tests/browser/fonts/JetBrainsMono-${file}.woff2)`, { weight, style });
    await face.load();
    document.fonts.add(face);
  }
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
  async create({ doc, gen, width = 480, height = 240, left = 0, top = 0, shared = false, smooth = false, theme, size = 14, spy = true, hooks, intents, effects: fxSpec = null, mouse, ext = [], gpuPasses, wheelZoom = false, renderer, noWebgl2 = false, sharedOptions = {}, overlay = false }) {
    await fontReady;
    // The Canvas2D renderer has no GL context to spy on.
    if (renderer === 'canvas2d' || noWebgl2) spy = false;
    if (gen) doc = gen.lines !== undefined ? genLines(gen.lines) : gen.repeat.repeat(gen.count);
    const parent = box(width, height, left, top);
    const gpuOptions = spy ? { wrapContext: wrap() } : {};
    if (!spy) spies.push(null);
    let gpu;
    if (overlay) {
      api.overlayDevice ??= OverlayDevice.create({ wrapContext: wrap() });
      gpu = api.overlayDevice;
    } else if (shared === true) {
      api.sharedDevice ??= GpuDevice.create({ shared: true, wrapContext: wrap(), ...sharedOptions });
      gpu = api.sharedDevice;
    }
    const compartment = new Compartment();
    effects.push(compartment);
    const extensions = [history(), compartment.of(fx(fxSpec)), canvas2d()];
    if (hooks) extensions.push(loggingHooks(hooks));
    if (intents !== undefined) extensions.push(inputIntents.of(intents));
    const extCompartment = new Compartment();
    extCompartments.push(extCompartment);
    extensions.push(extCompartment.of(ext.map((n) => EXT[n]())));
    // A browser without WebGL2: getContext('webgl2') returns null while the view is created.
    const getContext = HTMLCanvasElement.prototype.getContext;
    if (noWebgl2) {
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        return type === 'webgl2' ? null : getContext.call(this, type, ...rest);
      };
    }
    const view = new EditorView({
      parent,
      doc,
      extensions,
      gpu,
      gpuOptions,
      font: { family: `"${FAMILY}"`, size },
      wheel: { smooth, zoom: wheelZoom },
      theme,
      mouse,
      gpuPasses,
      renderer,
    });
    HTMLCanvasElement.prototype.getContext = getContext;
    view.on('renderpassunsupported', (v) => extLog.unsupported.push(v.passEvent));
    view.on('budgetexceeded', (v) => v.passEvent && extLog.budget.push(v.passEvent));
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
  /** Reconfigures view `i`'s extension-API compartment (see `EXT`). */
  setExt(i, names) {
    views[i].dispatch({ effects: extCompartments[i].reconfigure(names.map((n) => EXT[n]())) });
    return settle();
  },
  /** Drains what the extension-API test extensions recorded. */
  extLog() {
    const out = JSON.parse(JSON.stringify(extLog));
    for (const k of Object.keys(extLog)) if (Array.isArray(extLog[k])) extLog[k].length = 0;
    extLog.deviceSetups = extLog.deviceDisposes = extLog.fallback = extLog.updates = 0;
    return out;
  },
  /** Several dispatches before one frame. */
  dispatchMany(i, n) {
    for (let k = 0; k < n; k++) views[i].dispatch({ changes: { from: 0, insert: 'x' } });
    return settle();
  },
  domConsume: false,
  /** Page coordinates of the gutter at line `line`, `col` cells from the gutter's left edge. */
  gutterPos(i, line, col = 0) {
    const v = views[i];
    const r = v.dom.getBoundingClientRect();
    const s = v.surface;
    const m = v.metrics;
    return { x: r.left + (s.gutterX + (col + 0.5) * m.cellW) / m.dpr, y: r.top + (s.textY + (line + 0.5) * m.lineH - v.scrollTop * m.dpr) / m.dpr };
  },
  /** Waits (real time) until the Lezer worker's tokens for the current document are drawn. */
  async lezerWorkerTokens(i) {
    for (let k = 0; k < 200; k++) {
      const state = views[i].state;
      const cx = state.field(state.facet(language)[0].field);
      if (cx.bracketsExact) {
        settle();
        return true;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  },
  bracketMatch(i, pos) {
    return lezerBracketMatch(views[i].state, pos);
  },
  /** Waits (real time) until the TextMate worker's tokens for document version `version` are drawn. */
  async tmTokens(i, version) {
    const p = views[i].plugin(textmatePlugin);
    for (let k = 0; k < 200; k++) {
      if (p._version === version && p._last !== null && p._last.version === version && !p._last.provisional) {
        settle();
        return true;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  },
  rendererOf(i) {
    return views[i].device.kind;
  },
  layout(i) {
    const s = views[i].surface;
    return { textX: s.textX, gutterX: s.gutterX, height: s.height, cellW: views[i].metrics.cellW, plugin: views[i].plugin !== undefined };
  },
  hasOverlay(i) {
    return views[i].dom.querySelectorAll('canvas').length;
  },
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
      scrollDelta: Array.from(v.frameInfo.scrollDelta),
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
  /** Scrolls to `top` (and `left`) and steps `frames` frames: scroll, velocity and passes per frame. */
  scrollJump(i, top, frames, left) {
    const v = views[i];
    v.scrollTo({ top, left });
    const out = [];
    for (let f = 0; f < frames; f++) {
      clock.step();
      out.push({ top: v.scrollTop, left: v.scrollLeft, vx: v.frameInfo.scrollVelocity[0], vy: v.frameInfo.scrollVelocity[1], passes: v.stats.counters[17] });
    }
    return out;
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
      lineCount: v.state.doc.lineCount,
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
  /** Like scrollLoop, timing each frame: p50 and p95 in ms. */
  scrollTiming(i, frames, pxPerFrame) {
    const v = views[i];
    let dir = 1;
    const times = [];
    for (let f = 0; f < frames; f++) {
      if (v.scrollTop + pxPerFrame > v.maxScrollTop || (dir < 0 && v.scrollTop - pxPerFrame < 0)) dir = -dir;
      bench.injectWheel(v, 0, dir * pxPerFrame, 0, false, clock.time);
      const t0 = performance.now();
      clock.step();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    return { p50: times[frames >> 1], p95: times[Math.floor(frames * 0.95)] };
  },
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
      out.push([n, v.scrollTop - before, sent - v.scrollTop, up, ran ? c[11] : 0, v.surface.fracY]);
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
  /** Counts a view's 'contextlost' / 'contextrestored' events. */
  countContextEvents(i) {
    const c = (api.contextEvents[i] = { lost: 0, restored: 0 });
    views[i].on('contextlost', () => c.lost++);
    views[i].on('contextrestored', () => c.restored++);
  },
  contextEvents: {},
  /**
   * Benchmark B8 (life/many-editors): `n` small editors in `mode` ('private' | 'copy' | 'overlay').
   * Returns creation time, live WebGL contexts, backbuffer bytes, the time of a frame that redraws
   * every editor on screen, and of typing into one editor.
   */
  async manyEditors(mode, n, doc) {
    const ids = [];
    const t0 = performance.now();
    for (let k = 0; k < n; k++) {
      ids.push(
        await api.create({
          doc,
          width: 180,
          height: 96,
          left: (k % 5) * 196,
          top: Math.floor(k / 5) * 104,
          shared: mode === 'copy',
          overlay: mode === 'overlay',
          sharedOptions: { maxSurfacesPerDevice: 1000 },
          spy: false,
        }),
      );
    }
    settle();
    const createMs = performance.now() - t0;
    // Let the IntersectionObservers report which editors are off screen.
    await new Promise((r) => setTimeout(r, 100));
    settle();
    const devices = new Set(ids.map((i) => views[i].device));
    let contexts = 0;
    let bytes = 0;
    for (const d of devices) {
      if (!d.gl.isContextLost()) contexts++;
      bytes += d.canvas.width * d.canvas.height * 4;
    }
    if (mode === 'copy') for (const i of ids) bytes += views[i].canvas.width * views[i].canvas.height * 4;
    const visible = ids.filter((i) => views[i]._visible).length;
    // Every editor dirty at once, as after a theme change.
    let all = 0;
    let frames = 0;
    for (let r = 0; r < 5; r++) {
      for (const i of ids) views[i].surface.onInvalidate();
      const a = performance.now();
      frames += settle();
      all += performance.now() - a;
    }
    // Typing into the first editor.
    const a = performance.now();
    for (let r = 0; r < 30; r++) {
      views[ids[0]].dispatch({ changes: { from: 0, insert: 'x' } });
      settle();
    }
    const typeMs = (performance.now() - a) / 30;
    for (const i of ids) api.destroy(i);
    api.sharedDevice = undefined;
    api.overlayDevice = undefined;
    return { createMs, contexts, devices: devices.size, mb: bytes / 1048576, visible, allMs: all / 5, allFrames: frames / 5, typeMs };
  },
  /** Makes the page scrollable and scrolls it to `y`. */
  async scrollPage(y) {
    if (!document.getElementById('spacer')) {
      const el = box(10, 4000, 0, 0);
      el.id = 'spacer';
    }
    scrollTo(0, y);
    await new Promise((r) => setTimeout(r, 50));
    settle();
  },
  /** How many different Devices the views `ids` render on. */
  deviceCount(ids) {
    return new Set(ids.map((i) => views[i].device)).size;
  },
  /** `GpuDevice.create` with a group returns the group's live Device. */
  groupShares() {
    const a = GpuDevice.create({ group: 'g' });
    const b = GpuDevice.create({ group: 'g' });
    const c = GpuDevice.create({ group: 'h' });
    const ok = a === b && a !== c;
    a.destroy();
    c.destroy();
    return ok && GpuDevice.create({ group: 'g' }) !== a;
  },
  /**
   * Restores the lost context and counts, per frame of the test clock, how many of the views `ids` re-laid
   * out after the restore in that frame (§7.6.4: restores spread over frames under the device budget).
   */
  async restoreAndTrack(ids) {
    const lost = views[ids[0]].device;
    api.loseExt.restoreContext();
    for (let k = 0; k < 200 && lost.lost; k++) await new Promise((r) => setTimeout(r, 10));
    const pending = new Set(ids.filter((i) => views[i].surface.restored));
    const counts = [];
    for (let k = 0; k < 300 && pending.size > 0; k++) {
      clock.step();
      let n = 0;
      for (const i of pending) {
        if (!views[i].surface.restored) {
          pending.delete(i);
          n++;
        }
      }
      counts.push(n);
    }
    return { counts, left: pending.size };
  },
  sameDevice(a, b) {
    return views[a].device === views[b].device;
  },
  contextEventsOf(i) {
    return api.contextEvents[i];
  },
  edit(i, from, to, insert) {
    views[i].dispatch({ changes: { from, to, insert } });
    return settle();
  },
  /** Dispatches each transaction spec in turn with no frame or idle work between them, then settles. */
  dispatchAll(i, specs) {
    for (const spec of specs) views[i].dispatch(spec);
    return settle();
  },
  /** How far the syntax tree of view `i`'s state is parsed. */
  treeLen(i) {
    return syntaxTree(views[i].state).length;
  },
  lineStart(i, line) {
    return views[i].state.doc.lineStart(line);
  },
  lineEnd(i, line) {
    return views[i].state.doc.lineEnd(line);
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
  lineHeight(i) {
    return views[i].lineHeight;
  },
  searchFor(i, text) {
    views[i].dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: text })) });
    return settle();
  },
  /** Dispatches a Ctrl-wheel event on view `i`; true when the view prevented it. */
  ctrlWheel(i, deltaY) {
    const e = new WheelEvent('wheel', { deltaY, ctrlKey: true, bubbles: true, cancelable: true });
    views[i].dom.dispatchEvent(e);
    settle();
    return e.defaultPrevented;
  },
  rowInfo(i, line) {
    const v = views[i];
    return { row: v.rowOfLine(line), back: v.lineAtRow(v.rowOfLine(line)), visible: v.visibleLines, maxScrollTop: v.maxScrollTop, top: v.coordsAtPos(v.state.doc.lineStart(line)).top, lineH: v.lineHeight };
  },
  posAt(i, x, y) {
    return views[i].posAtCoords({ x, y });
  },
  zoomInfo(i) {
    const v = views[i];
    return { size: v.fontSize, lineH: v.metrics.lineH, topLine: v.surface.topLine };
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
