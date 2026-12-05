// Builds the GitHub Pages site into dist/:
//   index.html        landing page: benchmark results and the live glyphpad / CodeMirror 6 / Monaco comparison
//   compare/          one page per editor for the comparison's iframes
//   docs/<slug>/      the guide, rendered from docs/guide/*.md (see renderGuide below for the conventions)
//   demo/             the full demo editor (apps/demo)
//
// `--base=/glyphpad/` sets the site's base URL for hosting under a sub-path. `--no-demo` skips the demo.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import { classHighlighter, highlightCode } from '@lezer/highlight';
import { parser as jsParser } from '@lezer/javascript';
import { parser as htmlParser } from '@lezer/html';
import { parser as jsonParser } from '@lezer/json';

const dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(dir, '../..');
const out = resolve(dir, 'dist');
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const base = arg('base') ?? '/';
const guideDir = resolve(arg('guide') ?? join(root, 'docs/guide'));
const benchmarks = JSON.parse(readFileSync(join(dir, 'src/benchmarks.json'), 'utf8'));
const REPO = 'https://github.com/mako-taco/glyphpad';
// Appended to every script, stylesheet and frame URL. GitHub Pages lets browsers cache files for
// 10 minutes, so without it a new page can run an old script after a deploy.
const BUILD = Date.now().toString(36);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// --- Helpers -------------------------------------------------------------------------------------------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const url = (path = '') => `${base}${path}`;
const slugify = (s) =>
  s
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z]+;/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');

const PARSERS = {
  js: jsParser,
  javascript: jsParser,
  mjs: jsParser,
  jsx: jsParser.configure({ dialect: 'jsx' }),
  ts: jsParser.configure({ dialect: 'ts' }),
  typescript: jsParser.configure({ dialect: 'ts' }),
  tsx: jsParser.configure({ dialect: 'ts jsx' }),
  html: htmlParser,
  json: jsonParser,
};
/** Highlighted HTML for a code block, with the same token classes everywhere (`tok-*`, styled in site.css). */
function highlight(code, lang) {
  const parser = PARSERS[lang];
  if (!parser) return esc(code);
  let html = '';
  highlightCode(
    code,
    parser.parse(code),
    classHighlighter,
    (text, classes) => (html += classes ? `<span class="${classes}">${esc(text)}</span>` : esc(text)),
    () => (html += '\n'),
  );
  return html;
}
const codeBlock = (code, lang) => `<pre><code class="language-${esc(lang ?? '')}">${highlight(code.replace(/\n$/, ''), lang)}</code></pre>`;

function layout({ title, description, current, body, scripts = [] }) {
  const nav = [
    ['benchmarks', 'Benchmarks', url('#benchmarks'), true],
    ['compare', 'Try it', url('#compare'), false],
    ['docs', 'Guide', url('docs/'), false],
    ['demo', 'Demo', url('demo/'), false],
    ['github', 'GitHub', REPO, false],
  ];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#338ced"/><text x="16" y="23" font-family="monospace" font-size="19" font-weight="700" text-anchor="middle" fill="#fff">g</text></svg>')}">
<link rel="stylesheet" href="${url('site.css')}?v=${BUILD}">
</head>
<body>
<header class="site-header"><div class="wrap">
  <a class="logo" href="${url()}"><span class="logo-mark">g</span>glyphpad</a>
  <nav class="site-nav">${nav.map(([id, label, href, wide]) => `<a href="${href}"${wide ? ' class="wide"' : ''}${id === current ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
</div></header>
${body}
<footer class="site-footer"><div class="wrap">
  <span>glyphpad is MIT licensed. Pre-alpha: APIs will change.</span>
  <span><a href="${url('docs/')}">Guide</a> · <a href="${url('demo/')}">Demo</a> · <a href="${REPO}">GitHub</a> · <a href="${REPO}/blob/main/spikes/compete/RESULTS.md">Benchmark data</a></span>
</div></footer>
${scripts.map((s) => `<script type="module" src="${url(s)}?v=${BUILD}"></script>`).join('\n')}
</body>
</html>
`;
}

// --- Benchmark charts (static HTML; charts.js adds the hover tooltips) ---------------------------------
const editors = benchmarks.editors;
const fmt = (n, d) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
function chart(c) {
  const max = Math.max(...Object.values(c.values));
  const rows = editors
    .map((e) => {
      const v = c.values[e.id];
      const pct = max === 0 ? 0 : (v / max) * 100;
      const extra = c.extra ? ` · ${c.extra.label} ${fmt(c.extra.values[e.id], c.decimals)}` : '';
      const tip = `${e.label}: ${fmt(v, c.decimals)} ${c.unit}${extra}`;
      return `<span class="name${e.id === 'glyphpad' ? ' me' : ''}">${esc(e.label)}</span>
<span class="track" data-tip="${esc(tip)}" data-tip-title="${esc(c.title)}"><span class="bar-area"><span class="bar" style="width:${pct.toFixed(2)}%;background:var(--ed-${e.id})"></span></span><span class="val">${fmt(v, c.decimals)} <small>${esc(c.unit)}</small></span></span>`;
    })
    .join('\n');
  return `<figure class="chart" id="chart-${c.id}" style="margin:0">
<span class="better">${c.lowerIsBetter ? 'lower is better' : 'higher is better'}</span>
<h3>${esc(c.title)}</h3><p class="sub">${esc(c.subtitle)}</p>
<div class="bars" role="img" aria-label="${esc(`${c.title}: ${editors.map((e) => `${e.label} ${fmt(c.values[e.id], c.decimals)} ${c.unit}`).join(', ')}`)}">${rows}</div>
</figure>`;
}
function chartsTable() {
  return `<table><thead><tr><th>Measure</th>${editors.map((e) => `<th class="n">${esc(e.label)}</th>`).join('')}</tr></thead><tbody>
${benchmarks.charts
  .map((c) => `<tr><td>${esc(c.title)} (${esc(c.unit)})</td>${editors.map((e) => `<td class="n">${fmt(c.values[e.id], c.decimals)}${c.extra ? ` <small>/ ${fmt(c.extra.values[e.id], c.decimals)}</small>` : ''}</td>`).join('')}</tr>`)
  .join('\n')}
</tbody></table>`;
}

// --- Landing page ----------------------------------------------------------------------------------------
const v = (id, ed) => benchmarks.charts.find((c) => c.id === id).values[ed];
const QUICKSTART = `import { EditorState, EditorView, darkTheme } from 'glyphpad';
import { basicSetup } from 'glyphpad/basic-setup';
import { lezer } from 'glyphpad/lang-lezer';
import { dark } from 'glyphpad/themes/dark';
import { parser } from '@lezer/javascript';

const view = new EditorView({
  parent: document.getElementById('editor'),
  theme: darkTheme,
  state: EditorState.create({
    doc: 'console.log("hello, glyphpad")',
    extensions: [
      basicSetup,
      lezer({ parser, name: 'javascript', lineComment: '//' }),
      dark,
    ],
  }),
});`;
const PLUGIN = `import { StateEffectType, StateField, gutter } from 'glyphpad';

const toggle = StateEffectType.define<number>({ name: 'toggleBreakpoint' });
const lines = StateField.define<ReadonlySet<number>>({
  name: 'breakpoints',
  create: () => new Set(),
  update(set, tr) {
    for (const e of tr.effects) if (e.is(toggle)) {
      set = new Set(set);
      set.has(e.value) ? set.delete(e.value) : set.add(e.value);
    }
    return set;
  },
});

/** A gutter of red dots: click a line number's left edge to toggle one. */
export const breakpoints = () => [lines, gutter({
  id: 'breakpoints', width: 1, color: '#e51400',
  lineText: (view, line, out) =>
    view.state.field(lines).has(line) ? ((out[0] = 0x25cf), 1) : 0,
  changed: (state, prev) => state.field(lines) !== prev.field(lines),
  pointerdown: (view, line) => (view.dispatch({ effects: toggle.of(line) }), true),
})];`;

const FEATURES = [
  ['Drawn on the GPU', 'Text is rendered from a glyph atlas on a WebGL2 canvas over a fixed monospace grid. The page holds 16 DOM nodes whatever the file size, with a Canvas 2D fallback.'],
  ['Built for huge files', 'A piece-tree text buffer and struct-of-arrays line tables keep 10 MB, 366k-line files fast to open, scroll and edit.'],
  ['No garbage on the hot path', 'Per-frame and per-keystroke code doesn\'t allocate, enforced by lint rules and tested in CI, so the GC never interrupts typing or scrolling.'],
  ['Real syntax highlighting', 'Lezer grammars on the main thread or in a Web Worker, and TextMate grammars (VS Code\'s) in a worker with Oniguruma WASM.'],
  ['Language servers', '@glyphpad/lsp talks LSP over a Web Worker, WebSocket or MessagePort: diagnostics, hover and go-to-definition.'],
  ['Extensible by design', 'State fields, effects, facets and view plugins in the CodeMirror 6 style. Gutters, tooltips, panels, overlays and search are all plugins.'],
  ['Multiple cursors', 'Box selection, add-cursor-at-next-match, column editing and drag-to-move, with a VS Code keymap from @glyphpad/keys.'],
  ['Framework-agnostic', 'Plain TypeScript with no framework dependency. Mount it in React, Vue, Svelte or a bare page.'],
  ['Accessible', 'A hidden textarea carries IME and screen-reader input, and an announcer reads selections and changes aloud.'],
];

const lines10 = '366,655';
/** The live comparison's editors: frame id, label, version note, editor color/benchmark id. */
const COMPARE_EDITORS = [
      ['glyphpad', 'glyphpad', 'WebGL2 · motion blur', 'glyphpad'],
      ['codemirror', 'CodeMirror 6', '6.44', 'codemirror6'],
      ['monaco', 'Monaco', '0.58', 'monaco'],
    ];
/**
 * Heap right after loading, per file size in MB (spikes/compete/RESULTS.md: each editor on its own
 * page, after a GC; Monaco is the highlighted `monaco-tuned` configuration the comparison runs).
 * The live page can't measure this itself: its three frames share one JS heap.
 */
const HEAP = { 1: { glyphpad: 5, codemirror6: 5, monaco: 17 }, 10: { glyphpad: 14, codemirror6: 22, monaco: 45 } };
const home = layout({
  title: 'glyphpad: a GPU-rendered code editor for the web',
  description: `glyphpad is a TypeScript code editor drawn on a WebGL2 canvas. Open, scroll and type in a ${lines10}-line file without dropping frames. Compare it live against Monaco and CodeMirror 6.`,
  current: 'home',
  scripts: ['charts.js', 'compare.js', 'playground.js'],
  body: `
<section class="hero"><div class="wrap">
  <span class="badge">pre-alpha · TypeScript · WebGL2</span>
  <h1>The web-based code editor that <em>never drops a frame</em></h1>
  <p class="lede">glyphpad draws code on the GPU instead of building it out of DOM nodes. It opens, scrolls and types through huge files faster than Monaco, CodeMirror 6 and Ace, with less memory. Don't take our word for it: try all three side by side below.</p>
  <div class="cta">
    <a class="btn primary" href="#compare">Try it against Monaco and CodeMirror</a>
    <a class="btn" href="${url('docs/')}">Read the guide</a>
    <a class="btn" href="${REPO}">GitHub</a>
  </div>
  <div class="tiles">
    <div class="tile"><div class="num">${v('jump-dropped', 'glyphpad')}<small>/ 120</small></div><div class="what">dropped frames jumping around a 10&nbsp;MB file, CPU slowed 4×</div><div class="vs">CodeMirror 6 drops ${v('jump-dropped', 'codemirror6')}</div></div>
    <div class="tile"><div class="num">${fmt(v('type-latency', 'glyphpad'), 1)}<small>ms</small></div><div class="what">median keystroke-to-screen latency in the same file</div><div class="vs">Monaco ${fmt(v('type-latency', 'monaco'), 1)} ms · CodeMirror 6 ${fmt(v('type-latency', 'codemirror6'), 1)} ms</div></div>
    <div class="tile"><div class="num">${v('heap', 'glyphpad')}<small>MB</small></div><div class="what">JavaScript heap with the 10&nbsp;MB file open</div><div class="vs">Monaco ${v('heap', 'monaco')} MB · Ace ${v('heap', 'ace')} MB</div></div>
    <div class="tile"><div class="num">${v('dom-nodes', 'glyphpad')}</div><div class="what">DOM nodes on the page, at any file size</div><div class="vs">Monaco ${v('dom-nodes', 'monaco')} · CodeMirror 6 ${v('dom-nodes', 'codemirror6')}</div></div>
  </div>
</div></section>

<section class="block" id="compare"><div class="wrap">
  <p class="eyebrow">Try it yourself</p>
  <h2>Head-to-head comparison on a 367k line JS file</h2>
  <p class="intro">This is the file from our benchmarks: 10&nbsp;MB of JavaScript, highlighted by each editor's own JavaScript mode. Load it, then drag the scrollbars, scroll and type. Each editor runs in its own tab and loads one after another. Load time, DOM nodes, dropped frames and the jump test in the table are measured on your machine.</p>
  <div class="compare-bar">
    <select data-size aria-label="File size"><option value="10" selected>10 MB · ${lines10} lines</option><option value="1">1 MB · 36,923 lines</option></select>
    <button class="btn primary" data-load>Start</button>
    <button class="btn" data-jump disabled>Run the jump test</button>
  </div>
  <p class="compare-note" data-note>Loading downloads Monaco and CodeMirror (about 4 MB) and builds three 10 MB documents, so it takes a few seconds.</p>
  <div class="tabs" role="tablist" aria-label="Editor">
    ${COMPARE_EDITORS.map(([id, label, ver, color], i) => `<button class="tab${i === 0 ? ' active' : ''}" role="tab" id="tab-${id}" aria-controls="pane-${id}" aria-selected="${i === 0}" data-tab="${id}"><span class="dot" style="background:var(--ed-${color})"></span>${label}<span class="ver">${ver}</span></button>`).join('')}
  </div>
  <div class="tab-panels">
    ${COMPARE_EDITORS.map(([id, label], i) => `<div class="pane${i === 0 ? ' active' : ''}" role="tabpanel" id="pane-${id}" aria-labelledby="tab-${id}" data-pane="${id}" data-label="${label}"><div class="pane-editor"><div class="placeholder">Press Start to load the file</div></div></div>`).join('\n    ')}
  </div>
  <table class="compare-table">
    <thead><tr><th>Editor</th><th class="n">Load</th><th class="n" title="JavaScript heap right after loading, measured with each editor on its own page after a garbage collection (the benchmark's figure)">Heap after load*</th><th class="n">DOM nodes</th><th class="n" title="Frames over 1.5× your display's interval in the last 5 s, counted while you scroll or type in that editor">Dropped frames (last 5 s)</th><th class="n" title="Dropped frames over 120 random jumps">Jump test</th></tr></thead>
    <tbody>
    ${COMPARE_EDITORS.map(([id, label, , color]) => `<tr data-row="${id}" data-heap-1="${HEAP[1][color]}" data-heap-10="${HEAP[10][color]}"><td><span class="dot" style="background:var(--ed-${color})"></span>${label}</td><td class="n" data-stat="load">–</td><td class="n" data-stat="heap">–</td><td class="n" data-stat="nodes">–</td><td class="n" data-stat="live">–</td><td class="n" data-stat="jump">–</td></tr>`).join('\n    ')}
    </tbody>
  </table>
  <p class="compare-fine">glyphpad has motion blur on (<code>@glyphpad/motion-blur</code>); the benchmark numbers below were measured without it. Monaco runs with <code>largeFileOptimizations: false</code>. By default it turns highlighting off above 300k lines, so on the 10&nbsp;MB file it would show plain text. Its minimap is off to give it more room. *Heap after load comes from our benchmark, which measures each editor on its own page after a garbage collection. This page can't measure it live: the three editors share one JavaScript heap. CodeMirror 6 shows a far-away part of a large file as plain text until its background parse catches up; that's expected, not a bug in this page.</p>
</div></section>

<section class="block" id="language-features"><div class="wrap">
  <p class="eyebrow">Language features</p>
  <h2>A real language server, in the browser</h2>
  <p class="intro">This editor is talking to the TypeScript compiler running in a Web Worker, through <code>@glyphpad/lsp</code>. Hover a name for its type, press F12 or Cmd/Ctrl+click to jump to a definition, and fix the error at the bottom. The VS Code keymap from <code>@glyphpad/keys</code> is on too, and motion blur kicks in when you scroll fast.</p>
  <div class="playground" id="playground" data-root="${url()}">
    <div class="pane-head"><span class="dot" style="background:var(--ed-glyphpad)"></span>route.ts<span class="ver" data-lsp-status>starting the language server…</span></div>
    <div class="playground-editor"><div class="placeholder">Loading the editor…</div></div>
  </div>
</div></section>

<section class="block" id="benchmarks"><div class="wrap">
  <p class="eyebrow">Benchmarks</p>
  <h2>Faster where it matters, with a fraction of the memory</h2>
  <p class="intro">We measured glyphpad against CodeMirror 6, Monaco and Ace with the same harness: the same ${esc(benchmarks.document)}, the same window and font, each editor's own highlighting.</p>
  <div class="legend">${editors.map((e) => `<span><i class="swatch" style="background:var(--ed-${e.id})"></i>${esc(e.label)}</span>`).join('')}</div>
  <div class="charts">
    ${benchmarks.charts.map(chart).join('\n    ')}
  </div>
  <div class="tradeoff">${esc(benchmarks.tradeoff).replace('lezer({ worker })', '<code>lezer({ worker })</code>')}</div>
  <details class="table-view"><summary>Show the numbers as a table</summary>${chartsTable()}</details>
  <p class="method">${esc(benchmarks.machine)} Versions: ${editors.map((e) => `${esc(e.label)} ${esc(e.version)}`).join('; ')}. Median of 3 runs. Full method, 1× and 4× CPU, 1&nbsp;MB and 10&nbsp;MB results, and caveats: <a href="${REPO}/blob/main/spikes/compete/RESULTS.md">spikes/compete/RESULTS.md</a>. Reproduce with <code>pnpm spike:compete</code>.</p>
</div></section>

<section class="block" id="features"><div class="wrap">
  <p class="eyebrow">What's inside</p>
  <h2>An editor engine, not a text area with colors</h2>
  <p class="intro">glyphpad is a library for building editors: a state model, a renderer and a plugin system, each designed around a frame budget.</p>
  <div class="features">${FEATURES.map(([h, p]) => `<div class="feature"><h3>${esc(h)}</h3><p>${esc(p)}</p></div>`).join('')}</div>
</div></section>

<section class="block" id="start"><div class="wrap">
  <p class="eyebrow">Get started</p>
  <h2>A few lines to mount, a few more to extend</h2>
  <p class="intro">glyphpad isn't on npm yet. Clone the repository and build it with <code>pnpm install && pnpm build</code>, then import it as below. The <a href="${url('docs/')}">guide</a> covers usage, plugins, language servers and keybindings.</p>
  <div class="start">
    <div><h3>Mount an editor</h3>${codeBlock(QUICKSTART, 'ts')}</div>
    <div><h3>Write a plugin</h3>${codeBlock(PLUGIN, 'ts')}</div>
  </div>
  <div class="cta" style="justify-content:flex-start;margin-top:20px">
    <a class="btn primary" href="${url('docs/')}">Read the guide</a>
    <a class="btn" href="${url('demo/')}">Open the full demo</a>
  </div>
</div></section>
`,
});
writeFileSync(join(out, 'index.html'), home);

// --- Guide: docs/guide/*.md -> docs/<slug>/index.html ------------------------------------------------------
// Conventions (shared with whoever writes the guide):
//   - the file name is the URL slug (usage.md -> docs/usage/); index.md, if present, becomes docs/
//   - the first "# " heading is the page title
//   - an optional `<!-- order: N -->` comment sets the sidebar order (then by file name)
//   - ## and ### headings get anchor ids and appear in the page's table of contents
//   - fenced code tagged js/ts/jsx/tsx/html/json is highlighted; other fences are plain
//   - relative links to other guide files (`plugins.md#facets`) point at the rendered pages
function renderGuide() {
  const files = existsSync(guideDir) ? readdirSync(guideDir).filter((f) => f.endsWith('.md')) : [];
  const pages = files
    .map((file) => {
      const src = readFileSync(join(guideDir, file), 'utf8');
      const slug = file.replace(/\.md$/, '');
      const title = /^#\s+(.+)$/m.exec(src)?.[1]?.replace(/`/g, '') ?? slug;
      const order = Number(/<!--\s*order:\s*(-?\d+)\s*-->/.exec(src)?.[1] ?? (slug === 'index' ? -1 : 1000));
      return { file, slug, title, order, src, href: slug === 'index' ? url('docs/') : url(`docs/${slug}/`) };
    })
    .sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
  const hrefFor = (target) => {
    const m = /^(?:\.\/)?([\w-]+)\.md(#.*)?$/.exec(target);
    if (!m) return null;
    const page = pages.find((p) => p.slug === m[1]);
    return page ? page.href + (m[2] ?? '') : null;
  };

  const shell = (page, content, toc) => {
    const i = pages.indexOf(page);
    const prev = i > 0 ? pages[i - 1] : null;
    const next = i >= 0 && i < pages.length - 1 ? pages[i + 1] : null;
    return layout({
      title: page ? `${page.title} · glyphpad guide` : 'glyphpad guide',
      description: page ? `${page.title}: the glyphpad guide.` : 'The glyphpad guide.',
      current: 'docs',
      body: `<div class="docs">
<nav class="sidebar" aria-label="Guide"><h4>Guide</h4><ul>${pages.map((p) => `<li><a href="${p.href}"${p === page ? ' aria-current="page"' : ''}>${esc(p.title)}</a></li>`).join('')}</ul>
<h4 style="margin-top:22px">More</h4><ul><li><a href="${url('demo/')}">Demo</a></li><li><a href="${url('#benchmarks')}">Benchmarks</a></li><li><a href="${REPO}">GitHub</a></li></ul></nav>
<article class="prose">${content}
${page ? `<div class="pager">${prev ? `<a href="${prev.href}"><small>Previous</small>${esc(prev.title)}</a>` : ''}${next ? `<a class="next" href="${next.href}"><small>Next</small>${esc(next.title)}</a>` : ''}</div>` : ''}
${page ? `<p class="method"><a href="${REPO}/edit/main/docs/guide/${page.file}">Edit this page on GitHub</a></p>` : ''}
</article>
${toc.length ? `<nav class="toc" aria-label="On this page"><h4>On this page</h4><ul>${toc.map((h) => `<li class="h${h.depth}"><a href="#${h.id}">${h.text}</a></li>`).join('')}</ul></nav>` : '<div></div>'}
</div>`,
    });
  };

  for (const page of pages) {
    const toc = [];
    const used = new Set();
    const marked = new Marked({
      gfm: true,
      renderer: {
        heading({ tokens, depth }) {
          const html = this.parser.parseInline(tokens);
          if (depth === 1) return `<h1>${html}</h1>\n`;
          let id = slugify(html) || 'section';
          for (let n = 2; used.has(id); n++) id = `${slugify(html)}-${n}`;
          used.add(id);
          if (depth <= 3) toc.push({ depth, id, text: html.replace(/<[^>]+>/g, '') });
          return `<h${depth} id="${id}">${html}<a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${depth}>\n`;
        },
        code({ text, lang }) {
          return codeBlock(text, (lang ?? '').split(/\s/)[0]);
        },
        link({ href, title, tokens }) {
          const target = hrefFor(href) ?? (/^[\w./-]+$/.test(href) && !href.startsWith('/') && !/^https?:/.test(href) ? `${REPO}/blob/main/docs/guide/${href}` : href);
          return `<a href="${esc(target)}"${title ? ` title="${esc(title)}"` : ''}>${this.parser.parseInline(tokens)}</a>`;
        },
      },
    });
    const html = marked.parse(page.src);
    const dest = page.slug === 'index' ? join(out, 'docs') : join(out, 'docs', page.slug);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, 'index.html'), shell(page, html, toc));
  }
  if (!pages.some((p) => p.slug === 'index')) {
    // No overview page: docs/ lists the guide's pages.
    mkdirSync(join(out, 'docs'), { recursive: true });
    const list = pages.length
      ? `<p>Start with any of these:</p><ul>${pages.map((p) => `<li><a href="${p.href}">${esc(p.title)}</a></li>`).join('')}</ul>`
      : `<p class="docs-empty">The guide is being written. Until it's here, the <a href="${REPO}#readme">README</a> and the <a href="${url('demo/')}">demo</a> are the best places to start.</p>`;
    writeFileSync(join(out, 'docs', 'index.html'), shell(null, `<h1>glyphpad guide</h1>${list}`, []));
  }
  return pages.length;
}
const guidePages = renderGuide();

// --- Scripts ------------------------------------------------------------------------------------------------
const core = (sub) => resolve(root, 'packages/core/src', `${sub}.ts`);
const glyphpadAlias = {
  name: 'glyphpad-sources',
  setup(b) {
    // The same core sources the demo bundles, so there's one copy of each facet.
    b.onResolve({ filter: /^glyphpad(\/.*)?$/ }, (a) => ({ path: core(a.path === 'glyphpad' ? 'index' : a.path.slice('glyphpad/'.length)) }));
    // The benchmark's document generator, so the comparison loads the same file the benchmarks measured.
    b.onResolve({ filter: /^@demo\/docs$/ }, () => ({ path: resolve(root, 'apps/demo/src/docs.ts') }));
  },
};
await build({
  entryPoints: { charts: join(dir, 'src/charts.ts'), playground: join(dir, 'src/playground.ts'), compare: join(dir, 'src/compare/compare.ts'), 'compare/glyphpad': join(dir, 'src/compare/glyphpad.ts'), 'compare/codemirror': join(dir, 'src/compare/codemirror.ts'), 'compare/monaco': join(dir, 'src/compare/monaco.ts') },
  outdir: out,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  define: { __DEV__: 'false', __BENCH__: 'false', __BUILD__: JSON.stringify(BUILD) },
  loader: { '.ttf': 'file' },
  assetNames: 'compare/[name]-[hash]',
  plugins: [glyphpadAlias],
  legalComments: 'none',
  logLevel: 'warning',
});
await build({
  entryPoints: [join(dir, 'node_modules/monaco-editor/esm/vs/editor/editor.worker.js')],
  outfile: join(out, 'compare/editor.worker.js'),
  bundle: true,
  format: 'iife',
  minify: true,
  logLevel: 'warning',
});
for (const id of ['glyphpad', 'codemirror', 'monaco']) {
  const css = existsSync(join(out, `compare/${id}.css`)) ? `<link rel="stylesheet" href="${id}.css?v=${BUILD}">` : '';
  writeFileSync(join(out, `compare/${id}.html`), `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${id}</title>${css}</head><body><script type="module" src="${id}.js?v=${BUILD}"></script></body></html>\n`);
}

// --- Static files and the demo ---------------------------------------------------------------------------
cpSync(join(dir, 'src/site.css'), join(out, 'site.css'));
cpSync(join(root, 'apps/demo/public/fonts'), join(out, 'fonts'), { recursive: true });
writeFileSync(join(out, '.nojekyll'), '');
if (!process.argv.includes('--no-demo')) {
  execFileSync(process.execPath, [join(root, 'apps/demo/build.mjs'), `--base=${base}demo/`], { stdio: 'inherit' });
  cpSync(join(root, 'apps/demo/dist'), join(out, 'demo'), { recursive: true });
}
console.log(`site built into ${out} (base ${base}, ${guidePages} guide pages)`);
