// Builds the Remote Web PWA into dist/web (served by `cvp relay serve`).
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist', 'web');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: { app: join(root, 'web', 'src', 'main.tsx') },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  outdir: out,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});
await build({ entryPoints: [join(root, 'web', 'src', 'app.css')], bundle: true, minify: true, outfile: join(out, 'app.css'), logLevel: 'warning' });
cpSync(join(root, 'web', 'index.html'), join(out, 'index.html'));
cpSync(join(root, 'web', 'public'), out, { recursive: true });
console.log(`web → ${out}`);
