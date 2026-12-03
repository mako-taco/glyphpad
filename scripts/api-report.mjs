// API reports (plan §20 M6, api-extractor): one `etc/<entry>.api.md` per public entry point of each
// published package, from the built .d.ts files. `--local` rewrites changed reports; without it (CI)
// a report that differs from the API fails the check, so API changes show up in review.
import { Extractor, ExtractorConfig } from '@microsoft/api-extractor';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const local = process.argv.includes('--local');
const packages = ['packages/core', 'packages/keys', 'packages/lsp'];
let failed = false;
for (const dir of packages) {
  const pkgDir = resolve(dir);
  const pkg = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8'));
  const entries = ['index', ...(pkg.buildEntries ?? [])];
  const reportFolder = resolve(pkgDir, 'etc');
  mkdirSync(reportFolder, { recursive: true });
  for (const entry of entries) {
    const config = ExtractorConfig.prepare({
      configObject: {
        projectFolder: pkgDir,
        mainEntryPointFilePath: resolve(pkgDir, `dist/types/${entry}.d.ts`),
        compiler: { overrideTsconfig: { compilerOptions: { lib: ['es2022', 'dom'], skipLibCheck: true, types: [], strict: true }, include: ['dist/types'] } },
        apiReport: { enabled: true, reportFileName: `${entry.replaceAll('/', '-')}.api.md`, reportFolder, reportTempFolder: resolve(pkgDir, '.tsbuild/api') },
        docModel: { enabled: false },
        dtsRollup: { enabled: false },
        tsdocMetadata: { enabled: false },
        messages: {
          compilerMessageReporting: { default: { logLevel: 'warning' } },
          extractorMessageReporting: { default: { logLevel: 'none' } },
          tsdocMessageReporting: { default: { logLevel: 'none' } },
        },
      },
      configObjectFullPath: resolve(pkgDir, 'api-extractor.json'),
      packageJsonFullPath: resolve(pkgDir, 'package.json'),
    });
    const result = Extractor.invoke(config, { localBuild: local, showVerboseMessages: false, messageCallback: (m) => {
      if (m.logLevel === 'none') m.handled = true;
    } });
    const name = `${pkg.name}${entry === 'index' ? '' : `/${entry}`}`;
    if (result.apiReportChanged) {
      if (local) console.log(`updated ${dir}/etc/${entry.replaceAll('/', '-')}.api.md`);
      else {
        console.error(`FAIL ${name}: the API changed; run \`pnpm api --local\` and commit ${dir}/etc/${entry.replaceAll('/', '-')}.api.md`);
        failed = true;
      }
    }
    if (!result.succeeded && !result.apiReportChanged) {
      console.error(`FAIL ${name}: api-extractor reported ${result.errorCount} errors`);
      failed = true;
    }
  }
}
if (failed) process.exit(1);
console.log('API reports match');
