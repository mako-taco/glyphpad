// Summarizes a demo metrics export (apps/demo/METRICS.md): frame-time percentiles, wheel event rate
// and the worst frames. Usage:
//   pnpm metrics:summary <export.json> [--json] [--worst=N]
import { readFileSync } from 'node:fs';
import { METRICS_SCHEMA, METRICS_VERSION, type MetricsExport } from '../src/metrics/schema.js';
import { formatSummary, summarize } from '../src/metrics/summary.js';

const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('--'));
const json = args.includes('--json');
const worst = Number(args.find((a) => a.startsWith('--worst='))?.slice(8) ?? 5);
if (files.length === 0) {
  console.error('usage: pnpm metrics:summary <export.json> [--json] [--worst=N]');
  process.exit(2);
}
for (const file of files) {
  const ex = JSON.parse(readFileSync(file, 'utf8')) as MetricsExport;
  if (ex.schema !== METRICS_SCHEMA) throw new Error(`${file}: not a ${METRICS_SCHEMA} export`);
  if (ex.version > METRICS_VERSION) console.warn(`${file}: version ${ex.version} is newer than this script (${METRICS_VERSION})`);
  const s = summarize(ex, worst);
  if (files.length > 1 && !json) console.log(`== ${file}`);
  console.log(json ? JSON.stringify(s, null, 2) : formatSummary(ex, s));
}
