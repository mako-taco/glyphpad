// The Lezer parse worker for the browser tests, bundled by run.ts into out/lezer.worker.js (import
// maps don't apply in workers).
import { serveLezer } from '../../packages/core/dist/lang-lezer-worker.bench.js';
import { parser } from '../../packages/core/node_modules/@lezer/javascript/dist/index.js';

serveLezer(parser);
