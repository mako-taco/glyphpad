// The Lezer parse worker for TypeScript documents with `?worker` (the parser configured as on the page).
import { parser } from '@lezer/javascript';
import { serveLezer } from '../../../packages/core/src/lang-lezer-worker.js';

serveLezer(parser.configure({ dialect: 'ts' }));
