// Builds the demo into dist/: a production bundle of the editor plus the page and its font.
// `--base=/glyphpad/` sets the page's base URL for hosting under a sub-path (GitHub Pages).
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

writeFileSync(resolve(out, 'index.html'), readFileSync(resolve(dir, 'index.html'), 'utf8').replace('%BASE%', base));
cpSync(resolve(dir, 'public'), out, { recursive: true });
console.log(`demo built into ${out} (base ${base})`);
