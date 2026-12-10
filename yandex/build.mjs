// Сборка функции: один файл index.js (всё внутри, node_modules не нужны) и архив function.zip для загрузки в Яндекс.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/package.json', '{"type":"commonjs"}');
await build({
  entryPoints: ['handler.js'], bundle: true, platform: 'node', target: 'node18', format: 'cjs',
  outfile: 'dist/index.js', minify: false, legalComments: 'none',
  nodePaths: ['../node_modules'], logLevel: 'info',
});
fs.rmSync('function.zip', { force: true });
execFileSync('zip', ['-j', '-q', 'function.zip', 'dist/index.js']);
console.log('function.zip:', (fs.statSync('function.zip').size / 1024).toFixed(0), 'КБ');
