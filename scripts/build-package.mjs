// Builds one package into dist/: a production bundle with __DEV__ = false
// (dev checks dead-code-eliminated, MEM-6), a development bundle with
// __DEV__ = true, and .d.ts files from tsc.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const pkgDir = resolve(process.argv[2] ?? '.');
const require = createRequire(import.meta.url);

rmSync(resolve(pkgDir, 'dist'), { recursive: true, force: true });

const common = {
  entryPoints: [resolve(pkgDir, 'src/index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2020',
  treeShaking: true,
  // Syntax minification is what folds `if (false) { ... }` away; identifiers stay readable.
  minifySyntax: true,
  legalComments: 'none',
  logLevel: 'warning',
};

await Promise.all([
  // Production also drops whitespace and comments; identifiers stay unmangled for readable stacks.
  build({ ...common, outfile: resolve(pkgDir, 'dist/index.js'), define: { __DEV__: 'false' }, minifyWhitespace: true }),
  build({ ...common, outfile: resolve(pkgDir, 'dist/index.dev.js'), define: { __DEV__: 'true' } }),
]);

const tsc = resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
execFileSync(process.execPath, [tsc, '-p', resolve(pkgDir, 'tsconfig.build.json')], { stdio: 'inherit' });
