// Builds one package into dist/: a production bundle with __DEV__ = false
// (dev checks dead-code-eliminated, MEM-6), a development bundle with
// __DEV__ = true, a benchmark bundle with __BENCH__ = true (benchmark hooks),
// and .d.ts files from tsc.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const pkgDir = resolve(process.argv[2] ?? '.');
const pkg = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8'));
const require = createRequire(import.meta.url);

rmSync(resolve(pkgDir, 'dist'), { recursive: true, force: true });

const common = {
  entryPoints: [resolve(pkgDir, 'src/index.ts')],
  bundle: true,
  // Plugin packages import glyphpad; bundling it would give them their own copy of every facet.
  external: Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }),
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
  build({ ...common, outfile: resolve(pkgDir, 'dist/index.js'), define: { __DEV__: 'false', __BENCH__: 'false' }, minifyWhitespace: true }),
  build({ ...common, outfile: resolve(pkgDir, 'dist/index.dev.js'), define: { __DEV__: 'true', __BENCH__: 'false' } }),
  // Benchmark build: production semantics plus the benchmark hooks (benchmark plan §4.2, §4.6).
  // Whitespace is kept so profiles and allocation samples point at readable lines.
  build({ ...common, outfile: resolve(pkgDir, 'dist/index.bench.js'), define: { __DEV__: 'false', __BENCH__: 'true' } }),
]);

// Subpath entries (`buildEntries` in package.json) import the main entry as the package itself,
// so a page that loads both gets one copy of it. Their modules reach the core only through it.
// Likewise an entry that imports another entry (glyphpad/lang-lezer uses glyphpad/highlight) imports
// it by its subpath, so both share one copy of its facets and tables.
const mainEntry = resolve(pkgDir, 'src/index.js');
const entryPaths = new Map((pkg.buildEntries ?? []).map((name) => [resolve(pkgDir, `src/${name}.js`), `${pkg.name}/${name}`]));
const external = {
  name: 'main-entry-external',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
      const target = resolve(args.resolveDir, args.path);
      if (target === mainEntry) return { path: pkg.name, external: true };
      const sub = entryPaths.get(target);
      return sub !== undefined ? { path: sub, external: true } : undefined;
    });
  },
};

const benchEntries = pkg.exports?.['.']?.bench !== undefined;
await Promise.all(
  (pkg.buildEntries ?? []).flatMap((name) => [
    build({ ...common, entryPoints: [resolve(pkgDir, `src/${name}.ts`)], outfile: resolve(pkgDir, `dist/${name}.js`), define: { __DEV__: 'false', __BENCH__: 'false' }, minifyWhitespace: true, plugins: [external] }),
    build({ ...common, entryPoints: [resolve(pkgDir, `src/${name}.ts`)], outfile: resolve(pkgDir, `dist/${name}.dev.js`), define: { __DEV__: 'true', __BENCH__: 'false' }, plugins: [external] }),
    ...(benchEntries ? [build({ ...common, entryPoints: [resolve(pkgDir, `src/${name}.ts`)], outfile: resolve(pkgDir, `dist/${name}.bench.js`), define: { __DEV__: 'false', __BENCH__: 'true' }, plugins: [external] })] : []),
  ]),
);

// Worker entries (`workerEntries`) run in their own global scope, so they bundle everything they
// import, dependencies included, into one self-contained module; hosts load them by URL.
await Promise.all(
  (pkg.workerEntries ?? []).map((name) =>
    build({ ...common, entryPoints: [resolve(pkgDir, `src/${name}.ts`)], outfile: resolve(pkgDir, `dist/${name}.js`), external: [], platform: 'browser', define: { __DEV__: 'false', __BENCH__: 'false' }, minify: true }),
  ),
);

// Assets served beside the bundles (`distFiles`: dist name to a file resolved from the package).
const pkgRequire = createRequire(resolve(pkgDir, 'package.json'));
for (const [name, from] of Object.entries(pkg.distFiles ?? {})) copyFileSync(pkgRequire.resolve(from), resolve(pkgDir, 'dist', name));

const tsc = resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
execFileSync(process.execPath, [tsc, '-p', resolve(pkgDir, 'tsconfig.build.json')], { stdio: 'inherit' });
