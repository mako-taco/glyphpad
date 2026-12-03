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
  alias: { glyphpad: resolve(dir, '../../packages/core/src/index.ts'), 'glyphpad/gpu': resolve(dir, '../../packages/core/src/gpu.ts'), 'glyphpad/gutter': resolve(dir, '../../packages/core/src/gutter.ts'), 'glyphpad/highlight': resolve(dir, '../../packages/core/src/highlight.ts'), 'glyphpad/tooltip': resolve(dir, '../../packages/core/src/tooltip.ts') },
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
// The TypeScript language server for @glyphpad/lsp (src/lsp/typescript-server.worker.ts): the
// TypeScript compiler, vscode-languageserver and the standard library .d.ts files in one worker.
const demoRequire = createRequire(resolve(dir, 'package.json'));
const tsLib = dirname(demoRequire.resolve('typescript-6/lib/typescript.js'));
await build({
  entryPoints: [resolve(dir, 'src/lsp/typescript-server.worker.ts')],
  outfile: resolve(out, 'typescript-server.worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  // The compiler requires these only when it runs under Node.
  external: ['fs', 'path', 'os', 'crypto', 'inspector', 'perf_hooks', 'buffer', 'source-map-support', '@microsoft/typescript-etw'],
  plugins: [
    {
      name: 'typescript-libs',
      setup(b) {
        b.onResolve({ filter: /^virtual:typescript-libs$/ }, () => ({ path: 'typescript-libs', namespace: 'typescript-libs' }));
        b.onLoad({ filter: /.*/, namespace: 'typescript-libs' }, () => {
          // lib.es2022.full.d.ts (the default library for the server's ES2022 target) and every lib it references.
          const files = {};
          const visit = (name) => {
            if (name in files) return;
            const text = readFileSync(resolve(tsLib, name), 'utf8');
            files[name] = text;
            for (const m of text.matchAll(/^\/\/\/ <reference lib="([^"]+)" \/>/gm)) visit(`lib.${m[1].toLowerCase()}.d.ts`);
          };
          visit('lib.es2022.full.d.ts');
          return { contents: `export default ${JSON.stringify(files)};`, loader: 'js' };
        });
      },
    },
  ],
  logLevel: 'error',
});

const core = createRequire(resolve(dir, '../../packages/core/package.json'));
mkdirSync(resolve(out, 'grammars'), { recursive: true });
copyFileSync(core.resolve('vscode-oniguruma/release/onig.wasm'), resolve(out, 'onig.wasm'));
copyFileSync(core.resolve('tm-grammars/grammars/python.json'), resolve(out, 'grammars/python.json'));

writeFileSync(resolve(out, 'index.html'), readFileSync(resolve(dir, 'index.html'), 'utf8').replace('%BASE%', base));
cpSync(resolve(dir, 'public'), out, { recursive: true });
console.log(`demo built into ${out} (base ${base})`);
