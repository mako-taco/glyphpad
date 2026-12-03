// Builds the demo into dist/: a production bundle of the editor plus the page and its font.
// `--base=/glyphpad/` sets the page's base URL for hosting under a sub-path (GitHub Pages).
import { build } from 'esbuild';
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const out = resolve(dir, 'dist');
const baseArg = process.argv.find((a) => a.startsWith('--base='));
const base = baseArg ? baseArg.slice('--base='.length) : './';

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [resolve(dir, 'src/main.ts')],
  outfile: resolve(out, 'main.js'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  sourcemap: true,
  define: { __DEV__: 'false', __BENCH__: 'false' },
  // Plugins import 'glyphpad': the same core sources the demo imports, so there's one copy of each facet.
  alias: { glyphpad: resolve(dir, '../../packages/core/src/index.ts'), 'glyphpad/gpu': resolve(dir, '../../packages/core/src/gpu.ts'), 'glyphpad/gutter': resolve(dir, '../../packages/core/src/gutter.ts'), 'glyphpad/highlight': resolve(dir, '../../packages/core/src/highlight.ts') },
  legalComments: 'none',
  logLevel: 'warning',
});

// The TextMate worker, its WASM and the Python grammar for the TextMate sample (glyphpad/lang-textmate).
await build({
  entryPoints: [resolve(dir, '../../packages/core/src/lang-textmate.worker.ts')],
  outfile: resolve(out, 'textmate.worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  logLevel: 'warning',
});
// The Lezer parse workers for `?worker` (glyphpad/lang-lezer-worker), one per language.
await Promise.all(
  ['javascript', 'typescript'].map((name) =>
    build({
      entryPoints: [resolve(dir, `src/${name}.worker.ts`)],
      outfile: resolve(out, `${name}.worker.js`),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      minify: true,
      define: { __DEV__: 'false', __BENCH__: 'false' },
      logLevel: 'warning',
    }),
  ),
);
const core = createRequire(resolve(dir, '../../packages/core/package.json'));
mkdirSync(resolve(out, 'grammars'), { recursive: true });
copyFileSync(core.resolve('vscode-oniguruma/release/onig.wasm'), resolve(out, 'onig.wasm'));
copyFileSync(core.resolve('tm-grammars/grammars/python.json'), resolve(out, 'grammars/python.json'));

writeFileSync(resolve(out, 'index.html'), readFileSync(resolve(dir, 'index.html'), 'utf8').replace('%BASE%', base));
cpSync(resolve(dir, 'public'), out, { recursive: true });
console.log(`demo built into ${out} (base ${base})`);
