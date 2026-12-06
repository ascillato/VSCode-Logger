import * as esbuild from 'esbuild';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copySntrup761, ssh2Bundle } from './ssh2-bundle.mjs';

const isWatch = process.argv.includes('--watch');
const isProduction = process.argv.includes('--production');
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(rootDir, 'out');
const outfile = path.join(outDir, 'extension.js');

const buildOptions = {
  entryPoints: [path.join(rootDir, 'src', 'extension.ts')],
  outfile,
  bundle: true,
  charset: 'utf8',
  external: ['vscode', 'cpu-features', '*.node'],
  format: 'cjs',
  // Preserve names used by dependency runtime checks and error reporting.
  keepNames: isProduction,
  legalComments: 'none',
  logLevel: 'info',
  minify: isProduction,
  platform: 'node',
  plugins: [ssh2Bundle],
  sourcemap: true,
  sourcesContent: false,
  target: 'node20',
};

async function prepareOutputDirectory() {
  await rm(outDir, { force: true, recursive: true });
  await mkdir(outDir, { recursive: true });
  const packages = [
    ['@noble/post-quantum', 'LICENSE'],
    ['@noble/curves', 'LICENSE'],
    ['@noble/hashes', 'LICENSE'],
    ['@oqs/liboqs-js', 'LICENSE.md'],
  ];
  const notices = await Promise.all(packages.map(async ([name, file]) => {
    const license = await readFile(path.join(rootDir, 'node_modules', name, file), 'utf8');
    return `${name}\n\n${license.trim()}\n`;
  }));
  await writeFile(path.join(outDir, 'ssh-crypto-licenses.txt'), notices.join('\n'));
  await copySntrup761(outDir);
}

async function main() {
  await prepareOutputDirectory();

  if (!isWatch) {
    await esbuild.build(buildOptions);
    return;
  }

  const context = await esbuild.context(buildOptions);
  await context.watch();
  console.log('Watching bundled extension host build...');

  const dispose = async () => {
    await context.dispose();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void dispose();
  });
  process.on('SIGTERM', () => {
    void dispose();
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
