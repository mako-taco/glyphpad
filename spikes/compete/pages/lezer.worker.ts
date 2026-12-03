// The Lezer parse worker for the `glyphpad-worker` variant.
import { parser } from '@lezer/javascript';
import { serveLezer } from 'glyphpad/lang-lezer-worker';

serveLezer(parser);
