// M0 browser spikes: WebGL2 smoke test, D2 atlas crispness vs DOM text, D10 scroll limits and IME
// event sequences. Usage: pnpm spike:browser [-- --ci]
// Uses the system Chrome when present (local runs), otherwise Playwright's Chromium (CI).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';

const CI = process.argv.includes('--ci');
const here = fileURLToPath(new URL('.', import.meta.url));
const outDir = `${here}out`;
mkdirSync(outDir, { recursive: true });
const SYSTEM_CHROME = '/usr/local/bin/google-chrome';
const SIZES = CI ? [13] : [11, 12, 13, 14, 15, 16];
const DPRS = [1, 2];

interface D2Geometry {
  size: number;
  dpr: number;
  backW: number;
  backH: number;
  [k: string]: unknown;
}
interface D2Analysis {
  stats: Record<string, { ink: number; sharpness: number; edgePixels: number }>;
  diffs: Record<string, { meanAbs: number; pctOver32: number; max: number }>;
}

async function newPage(browser: Browser, dpr: number): Promise<Page> {
  const ctx = await browser.newContext({ deviceScaleFactor: dpr, viewport: { width: 1200, height: 900 } });
  const page = await ctx.newPage();
  await page.setContent('<!doctype html><html><body></body></html>');
  await page.addScriptTag({ path: `${here}page.js` });
  return page;
}

const browser = await chromium.launch({
  executablePath: existsSync(SYSTEM_CHROME) ? SYSTEM_CHROME : undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const results: Record<string, unknown> = { browser: browser.version(), ci: CI };
let failed = false;

// --- WebGL2 smoke --------------------------------------------------------------------------------
{
  const page = await newPage(browser, 1);
  const smoke = await page.evaluate(() => (window as any).spike.smoke());
  results.smoke = smoke;
  console.log('WebGL2:', JSON.stringify(smoke));
  if (!smoke.webgl2) failed = true;
  await page.context().close();
}

// --- D2: bitmap atlas vs DOM text ------------------------------------------------------------------
const d2: unknown[] = [];
for (const dpr of DPRS) {
  const page = await newPage(browser, dpr);
  for (const size of SIZES) {
    const geo: D2Geometry = await page.evaluate((s) => (window as any).spike.d2Render(s), size);
    const shots: Record<string, string> = {};
    for (const id of ['dom', 'atlas', 'canvasLine', 'canvasGrid']) {
      shots[id] = `data:image/png;base64,${(await page.locator(`#${id}`).screenshot()).toString('base64')}`;
    }
    const analysis: D2Analysis = await page.evaluate(
      (a) => (window as any).spike.analyze(a.shots, a.w, a.h),
      { shots, w: geo.backW, h: geo.backH },
    );
    const png: string = await page.evaluate(
      (a) => (window as any).spike.compose(a.shots, a.w, a.h, a.title),
      { shots, w: geo.backW, h: geo.backH, title: `${size}px @ DPR ${dpr} (${results.browser}, ${(results.smoke as any).renderer})` },
    );
    writeFileSync(`${outDir}/d2-${size}px-dpr${dpr}.png`, Buffer.from(png, 'base64'));
    const s = analysis.stats;
    const row = {
      ...geo,
      sharpnessAtlasOverDom: s.atlas!.sharpness / s.dom!.sharpness,
      inkAtlasOverDom: s.atlas!.ink / s.dom!.ink,
      ...analysis,
    };
    d2.push(row);
    console.log(
      `D2 ${size}px dpr${dpr}: cell ${geo.cellW}px (adv ${(geo.advanceCss as number).toFixed(3)}), ` +
        `sharpness atlas/DOM ${row.sharpnessAtlasOverDom.toFixed(3)}, ink atlas/DOM ${row.inkAtlasOverDom.toFixed(3)}, ` +
        `|atlas-grid| ${analysis.diffs.atlasVsCanvasGrid!.meanAbs.toFixed(2)}, |atlas-DOM| ${analysis.diffs.atlasVsDom!.meanAbs.toFixed(2)}, ` +
        `|canvasLine-DOM| ${analysis.diffs.canvasLineVsDom!.meanAbs.toFixed(2)}, baseline DOM ${geo.baselineDev} vs formula ${geo.formulaBaselineDev}, ` +
        `warm-up raster ${(geo.warmupRasterMs as number).toFixed(1)} ms + readback ${(geo.atlasReadbackMs as number).toFixed(1)} ms`,
    );
    // Correctness gate: the atlas must reproduce Canvas2D per-cell rendering on the same grid.
    if (analysis.diffs.atlasVsCanvasGrid!.pctOver32 > 1) failed = true;
  }
  await page.context().close();
}
results.d2 = d2;

// --- D10: native scroll limits and custom scroll precision -----------------------------------------
{
  const page = await newPage(browser, 1);
  const d10 = await page.evaluate(() => (window as any).spike.d10());
  results.d10 = d10;
  for (const r of d10.native) {
    console.log(
      `D10 native ${r.lines.toLocaleString()} lines: scrollHeight ${r.scrollHeight.toLocaleString()} px, ` +
        `reachable ${r.reachableLines.toLocaleString()} lines${r.allLinesReachable ? '' : ' (TRUNCATED)'}`,
    );
  }
  console.log('D10 custom:', JSON.stringify(d10.custom));
  await page.context().close();
}

// --- IME through CDP (Chromium only) -------------------------------------------------------------
{
  const page = await newPage(browser, 1);
  await page.evaluate(() => (window as any).spike.imeSetup());
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
  await cdp.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
  await cdp.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 });
  await cdp.send('Input.insertText', { text: '日本' });
  // Then plain typing after the composition, through real key events.
  await page.keyboard.type('a');
  const events = await page.evaluate(() => (window as any).spike.imeLog());
  const value = await page.locator('#ta').inputValue();
  results.ime = { events, finalValue: value };
  console.log(`IME: final value ${JSON.stringify(value)}; events: ${events.map((e: any) => `${e.type}${e.inputType ? `(${e.inputType})` : ''}${e.data ? `[${e.data}]` : ''}`).join(' ')}`);
  if (value !== '日本a') failed = true;
  await page.context().close();
}

await browser.close();
writeFileSync(`${outDir}/results.json`, JSON.stringify(results, null, 2) + '\n');
console.log(`\nwrote ${outDir}/results.json${failed ? ' — FAILED checks' : ''}`);
process.exit(failed ? 1 : 0);
