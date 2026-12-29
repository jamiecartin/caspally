/**
 * Builds the demo into one self-contained page, dist/index.html: the review app, the API and a
 * PostgreSQL that runs in the browser (PGlite). It can be hosted anywhere static or opened from disk.
 * Usage: npm run build -w @caspally/demo
 */
import { build, type Plugin } from 'esbuild';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

const here = import.meta.dirname;
const root = join(here, '../..');
const shim = (name: string) => join(here, 'src/shims', name);

/** The files the server reads at start: migrations and the sample projects' pay terms. */
const files = Object.fromEntries(
  ['db/migrations', 'config/projects'].flatMap((dir) => readdirSync(join(root, dir)).map((f) => [`/${dir}/${f}`, readFileSync(join(root, dir, f), 'utf8')])),
);

/** Swaps what a browser doesn't have (Fastify, Node's own modules) for the small stand-ins in src/shims. */
const standIns: Plugin = {
  name: 'stand-ins',
  setup(b) {
    b.onResolve({ filter: /^fastify$/ }, () => ({ path: shim('fastify.ts') }));
    b.onResolve({ filter: /^pg$/ }, () => ({ path: shim('node.ts') }));
    b.onResolve({ filter: /^node:/ }, ({ path }) => ({ path: path === 'node:fs' ? shim('fs.ts') : shim('node.ts') }));
  },
};

async function bundle(entry: string, define: Record<string, string>): Promise<(extension: string) => string> {
  const { outputFiles } = await build({
    entryPoints: [join(here, 'src', entry)],
    bundle: true,
    minify: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    legalComments: 'eof',
    define: { 'process.env.NODE_ENV': '"production"', ...define },
    plugins: [standIns],
  });
  return (extension) => outputFiles.find((f) => f.path.endsWith(extension))?.text ?? '';
}
const server = await bundle('server.ts', { FILES: JSON.stringify(files), 'import.meta.url': '"file:///packages/db/src/index.ts"' });
const app = await bundle('page.tsx', { SERVER: JSON.stringify(server('.js')) });

const pglite = dirname(createRequire(import.meta.url).resolve('@electric-sql/pglite'));
const packed = (name: string) => gzipSync(readFileSync(join(pglite, name)), { level: 9 }).toString('base64');

const page = readFileSync(join(here, 'index.html'), 'utf8')
  .replace('/* styles */', () => app('.css'))
  .replace('/* wasm */', () => packed('pglite.wasm'))
  .replace('/* data */', () => packed('pglite.data'))
  .replace('/* script */', () => app('.js').replaceAll('</script', '<\\/script'));
mkdirSync(join(here, 'dist'), { recursive: true });
writeFileSync(join(here, 'dist/index.html'), page);
console.log(`dist/index.html  ${(page.length / 1024 / 1024).toFixed(1)} MB`);
