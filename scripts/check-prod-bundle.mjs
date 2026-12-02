// MEM-6 production bundle test: dev-only checks must be compiled out of the production bundles,
// and present in the development bundles (so the test can't pass vacuously).
import { readFileSync } from 'node:fs';

const FORBIDDEN = [
  { name: 'Proxy construction', re: /new Proxy\b/ },
  // Error classes are exported in both builds, but in production they are plain `Error` aliases:
  // the class bodies (and their name strings) must be gone.
  { name: 'StaleBorrowError class', re: /["'`]StaleBorrowError["'`]/ },
  { name: 'BorrowMutationError class', re: /["'`]BorrowMutationError["'`]/ },
  { name: 'PoolLeakError class', re: /["'`]PoolLeakError["'`]/ },
  { name: 'PoolHandleError class', re: /["'`]PoolHandleError["'`]/ },
  { name: 'stale-borrow check', re: /after its callback returned/ },
  { name: 'pool stack sampling', re: /devSampleStack|acquired here/ },
  { name: 'typed-array copy-compare', re: /devCheckViews|devView/ },
  { name: 'double-release check', re: /already-released handle|released twice/ },
  { name: 'arena poisoning', re: /3735928559|0xdeadbeef/i },
  { name: '__DEV__ reference', re: /__DEV__/ },
];

const packages = ['packages/core'];
let failed = false;
for (const pkg of packages) {
  const prod = readFileSync(`${pkg}/dist/index.js`, 'utf8');
  const dev = readFileSync(`${pkg}/dist/index.dev.js`, 'utf8');
  for (const { name, re } of FORBIDDEN) {
    if (re.test(prod)) {
      console.error(`FAIL ${pkg}: production bundle contains ${name}`);
      failed = true;
    }
    if (name !== '__DEV__ reference' && !re.test(dev)) {
      console.error(`FAIL ${pkg}: development bundle is missing ${name} (check is vacuous)`);
      failed = true;
    }
  }
  console.log(`${pkg}: production ${prod.length} B, development ${dev.length} B`);
}
if (failed) process.exit(1);
console.log('production bundles contain no dev-check code');
