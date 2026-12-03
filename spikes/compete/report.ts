// Markdown summary of spikes/compete/out/results.json: the median across runs of each run's metric.
// Usage: tsx spikes/compete/report.ts (run.ts calls it at the end)
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Row = Record<string, any>;
const outDir = join(fileURLToPath(new URL('.', import.meta.url)), 'out');

function med(xs: number[]): number {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? (s[Math.floor((s.length - 1) / 2)] as number) : NaN;
}
function f(x: number, d = 1): string {
  return Number.isFinite(x) ? x.toFixed(d) : '–';
}

export function report(): string {
  const data = JSON.parse(readFileSync(join(outDir, 'results.json'), 'utf8')) as { machine: Row; versions: Row; runs: number; throttles: number[]; results: Row[] };
  const editors = [...new Set(data.results.map((r) => r.editor as string))];
  const sizes = [...new Set(data.results.map((r) => r.mb as number))];
  const throttles = data.throttles ?? [1, 4];
  const lines: string[] = [
    '# Competitor comparison',
    '',
    `Chrome ${data.machine.chrome}, ${data.machine.cpu}, ${data.machine.memGB} GB, macOS ${data.machine.macos}, ${data.machine.headed ? 'headed' : 'headless'}, GPU: ${data.machine.gpu}. 1200×900 CSS px at DPR 2, JetBrains Mono 14/20 px. Median of ${data.runs} run(s).`,
    '',
    `Versions: ${Object.entries(data.versions).map(([k, v]) => `${k} ${v}`).join(', ')}; glyphpad at the working tree.`,
    '',
  ];
  for (const mb of sizes) {
    const rows = (ed: string) => data.results.filter((r) => r.editor === ed && r.mb === mb);
    const any = data.results.find((r) => r.mb === mb) as Row;
    lines.push(`## ${mb} MB JavaScript (${any.lines.toLocaleString('en-US')} lines)`, '');
    lines.push('| Editor | First paint ms | JS heap MB | DOM nodes |', '|---|---:|---:|---:|');
    for (const ed of editors) {
      const rs = rows(ed);
      lines.push(`| ${ed} | ${f(med(rs.map((r) => r.load.firstPaintMs)), 0)} | ${f(med(rs.map((r) => r.heapMB)), 0)} | ${f(med(rs.map((r) => r.domNodes)), 0)} |`);
    }
    lines.push('');
    for (const t of throttles) {
      const k = `x${t}`;
      lines.push(
        `### ${t}× CPU`,
        '',
        '| Editor | Scroll: main ms/frame | Scroll: renderer+GPU CPU ms/frame | Scroll: dropped | Jump: frame p95 ms | Jump: dropped /120 | Type: latency p50 / p95 ms | Type: main ms/frame | Type: dropped | Wheel: px moved / latency p95 ms |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
      );
      for (const ed of editors) {
        const rs = rows(ed).map((r) => r[k]).filter(Boolean);
        const m = (fn: (x: Row) => number): number => med(rs.map(fn));
        lines.push(
          `| ${ed} | ${f(m((x) => x.scroll.busyMsPerFrame))} | ${f(m((x) => x.scroll.cpuMsPerFrame))} | ${f(m((x) => x.scroll.dropped), 0)} | ${f(m((x) => x.jump.frameP95))} | ${f(m((x) => x.jump.dropped), 0)} | ${f(m((x) => x.type.latP50))} / ${f(m((x) => x.type.latP95))} | ${f(m((x) => x.type.busyMsPerFrame))} | ${f(m((x) => x.type.dropped), 0)} | ${f(m((x) => x.wheel.scrolledPx), 0)} / ${f(m((x) => x.wheel.latP95))} |`,
        );
      }
      lines.push('');
    }
  }
  const md = lines.join('\n');
  writeFileSync(join(outDir, 'report.md'), md);
  return md;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(report());
