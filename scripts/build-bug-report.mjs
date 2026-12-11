import { build } from 'esbuild';
import fs from 'fs';

/**
 * Bundle the bug-report CLI into `<outDir>/index.js`.
 * Shared by scripts/build-hooks.js and the distribution test, which builds the
 * (gitignored) bundle on demand so `npm pack` can be checked on a fresh checkout.
 */
export async function buildBugReportCli({ outDir = 'dist/bug-report' } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const outfile = `${outDir}/index.js`;
  await build({
    entryPoints: ['scripts/bug-report/cli.ts'],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outfile,
    minify: true,
    logLevel: 'error',
    external: [
      'fs', 'fs/promises', 'path', 'os', 'child_process', 'url',
      'crypto', 'http', 'https', 'net', 'stream', 'util', 'events',
      'buffer', 'querystring', 'readline', 'tty', 'assert',
      'bun:sqlite',
    ],
  });
  fs.chmodSync(outfile, 0o755);
  return outfile;
}
