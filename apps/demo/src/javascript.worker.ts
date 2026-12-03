// The Lezer parse worker for JavaScript documents with `?worker`.
import { parser } from '@lezer/javascript';
import { serveLezer } from '../../../packages/core/src/lang-lezer-worker.js';

serveLezer(parser);
